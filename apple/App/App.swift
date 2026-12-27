import UIKit
import WebKit

@main final class App: UIResponder, UIApplicationDelegate {}

final class Scene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene:scene)
        self.window = window
        window.rootViewController = Host()
        window.makeKeyAndVisible()
    }
    func sceneWillResignActive(_ scene: UIScene) { window?.rootViewController?.view.isHidden = true }
    func sceneDidBecomeActive(_ scene: UIScene) { window?.rootViewController?.view.isHidden = false }
    func sceneDidEnterBackground(_ scene: UIScene) {
        (window?.rootViewController as? Host)?.close()
        window?.rootViewController = nil
    }
    func sceneWillEnterForeground(_ scene: UIScene) {
        if window?.rootViewController == nil { window?.rootViewController = Host() }
    }
    func sceneDidDisconnect(_ scene: UIScene) { (window?.rootViewController as? Host)?.close() }
}

actor Session {
    private var vault: Vault?
    private var pending: Login?
    private var busy = false
    private var generation = 0
    private var deadline = ContinuousClock.now

    func lock() {
        generation += 1
        pending = nil
        vault = nil
        try? Storage.shared().revoke()
    }
    func call(_ action: String, _ payload: Object) async throws -> Object {
        if action == "lock" { lock(); return [:] }
        guard !busy else { throw Failure.changed }
        busy = true
        defer { busy = false }
        let epoch = generation
        func check() throws {
            try Task.checkCancellation()
            guard generation == epoch else { throw Failure.locked }
        }
        let store = try Storage.shared()
        if ContinuousClock.now >= deadline { vault = nil }
        if action == "list", vault == nil {
            return try ["locked":true,"signedOut":store.read() == nil,"items":[]]
        }
        if action == "login" || action == "twoStep" {
            let old = try store.read()
            if action == "login" {
                pending = nil
                let next = try await Login(server:Server(payload.required("server")),email:payload.required("email"),
                                           password:payload.required("password"),previous:old)
                try check()
                pending = next
            }
            guard let login = pending else { throw Failure.authentication }
            let pair = try await login.finish(action == "twoStep" ? payload : nil)
            try check()
            guard let (state,key) = pair else { return ["challenge":login.challenge,"providers":login.providers] }
            pending = nil
            var next = try Vault(state,key)
            try store.commit(&next.state,replacing:old?.version)
            try? store.enroll(state.account,key.bytes)
            next.publish()
            vault = next
            deadline = ContinuousClock.now.advanced(by:.seconds(120))
            return [:]
        }
        if action == "unlock" {
            guard var state = try store.read() else { throw Failure.locked }
            let key: VaultKey
            if let password = payload["password"] as? String {
                key = try state.unlock(password:password)
                try check()
                state.passwordAt = Date()
                let version = state.version
                try store.commit(&state,replacing:version)
                try? store.enroll(state.account,key.bytes)
            } else { key = try state.biometric(store) }
            try check()
            guard try store.isCurrent(state.version) else { throw Failure.changed }
            vault = try Vault(state,key)
            deadline = ContinuousClock.now.advanced(by:.seconds(120))
            vault?.publish()
            return [:]
        }
        guard var current = vault else { throw Failure.locked }
        let old = current.state.version
        if try !store.isCurrent(old) { vault = nil; throw Failure.locked }
        switch action {
        case "list": return ["locked":false,"items":current.items.map(\.summary)]
        case "detail": return try current.find(payload.required("id")).detail()
        case "copy":
            let field = payload.str("field")
            guard ["password","notes","username","totp"].contains(field) else { throw Failure.invalid }
            let value = try current.find(payload.required("id")).detail().required(field)
            let text = try field == "totp" ? otp(value) : value
            try check()
            await MainActor.run {
                if !Task.isCancelled {
                    UIPasteboard.general.setItems([["public.utf8-plain-text":text]],options:[.localOnly:true,.expirationDate:Date().addingTimeInterval(30)])
                }
            }
            return [:]
        case "sync","save":
            let server = try Server(current.state.server)
            var result = Object()
            if action == "sync" { try await current.fetch(server) }
            else { result["id"] = try await current.save(payload.obj("item"),server:server) }
            try check()
            try store.commit(&current.state,replacing:old)
            current.publish()
            vault = current
            return result
        default: throw Failure.unsupported
        }
    }
}

final class Host: UIViewController, WKNavigationDelegate, WKScriptMessageHandler {
    private let session = Session()
    private let index = Bundle.main.url(forResource:"index",withExtension:"html",subdirectory:"shared")
    private var initial = true
    private var web: WKWebView?
    private var timeout: Task<Void,Never>?
    private var task: Task<Void,Never>?

    override func viewDidLoad() {
        super.viewDidLoad()
        guard let index else { return }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.userContentController.add(self,name:"ward")
        let browser = WKWebView(frame:.zero,configuration:config)
        browser.navigationDelegate = self
        browser.allowsLinkPreview = false
        browser.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(browser)
        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([browser.topAnchor.constraint(equalTo:guide.topAnchor),browser.bottomAnchor.constraint(equalTo:guide.bottomAnchor),
                                     browser.leftAnchor.constraint(equalTo:guide.leftAnchor),browser.rightAnchor.constraint(equalTo:guide.rightAnchor)])
        web = browser
        browser.loadFileURL(index,allowingReadAccessTo:index.deletingLastPathComponent())
    }
    func close() {
        task?.cancel()
        timeout?.cancel()
        web?.configuration.userContentController.removeScriptMessageHandler(forName:"ward")
        web?.removeFromSuperview()
        web = nil
        Task { [session] in await session.lock() }
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard initial, action.targetFrame?.isMainFrame == true, action.request.url == index else { decisionHandler(.cancel); return }
        initial = false
        decisionHandler(.allow)
    }
    private func reply(_ message: Object) {
        web?.callAsyncJavaScript("window.wardReceive(message)",arguments:["message":message],in:nil,in:.page,completionHandler:nil)
    }
    func userContentController(_ controller: WKUserContentController,didReceive message: WKScriptMessage) {
        guard message.webView === web, web?.url == index, message.frameInfo.isMainFrame,
              let body = message.body as? Object, body["v"] as? Int == 1, let id = body["id"] as? String else { return }
        let action = body.str("action")
        if action == "lock" { task?.cancel(); timeout?.cancel() }
        task = Task { [weak self,session] in
            var envelope: Object = ["v":1,"id":id]
            do {
                envelope["result"] = try await session.call(action,body.obj("payload"))
                if ["login","unlock","twoStep"].contains(action), !Task.isCancelled {
                    self?.timeout?.cancel()
                    self?.timeout = Task { [weak self] in
                        do { try await Task.sleep(for:.seconds(120)) } catch { return }
                        self?.task?.cancel()
                        await session.lock()
                        self?.reply(["v":1,"id":"","result":["locked":true]])
                    }
                }
            } catch Failure.conflict { envelope["error"] = "This item changed. Sync and try again." }
            catch Failure.locked {
                self?.reply(["v":1,"id":"","result":["locked":true]])
                envelope["error"] = "Unlock Ward again."
            } catch { envelope["error"] = "Ward couldn't complete this request. Check your details and connection." }
            if !Task.isCancelled { self?.reply(envelope) }
        }
    }
}
