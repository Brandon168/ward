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
        // A fresh locked page, holding nothing from the vault, so coming back is instant.
        window?.rootViewController = Host()
    }
    func sceneWillEnterForeground(_ scene: UIScene) {
        if window?.rootViewController == nil { window?.rootViewController = Host() }
    }
    func sceneDidDisconnect(_ scene: UIScene) { (window?.rootViewController as? Host)?.close() }
}

final class Host: UIViewController, WKNavigationDelegate, WKScriptMessageHandler {
    private var answer: CheckedContinuation<String,Error>?
    private func finishPrompt(_ value: String? = nil) {
        guard let answer else { return }
        self.answer = nil
        if let alert = presentedViewController as? UIAlertController {
            alert.textFields?.first?.text = nil
            alert.dismiss(animated:false)
        }
        if let value { answer.resume(returning:value) }
        else { answer.resume(throwing:Failure.authentication) }
    }
    private func confirm(_ name: String) async throws -> String {
        guard web != nil, presentedViewController == nil, !Task.isCancelled else { throw Failure.locked }
        return try await withCheckedThrowingContinuation { continuation in
            answer = continuation
            let alert = UIAlertController(title:"Confirm master password",message:name,preferredStyle:.alert)
            alert.addTextField { field in
                field.isSecureTextEntry = true
                field.placeholder = "Master password"
                field.autocorrectionType = .no
                field.autocapitalizationType = .none
            }
            alert.addAction(UIAlertAction(title:"Cancel",style:.cancel) { [weak self] _ in self?.finishPrompt() })
            alert.addAction(UIAlertAction(title:"Confirm",style:.default) { [weak self,weak alert] _ in
                self?.finishPrompt(alert?.textFields?.first?.text)
            })
            present(alert,animated:true)
        }
    }
    private lazy var session = Session(storage:Storage.shared,publish:{ vault in Self.publishing.async { vault.publish() } },prompt:{ [weak self] name in
        guard let self else { throw Failure.locked }
        return try await self.confirm(name)
    }) { text in
        UIPasteboard.general.setItems([["public.utf8-plain-text":text]],options:[.localOnly:true,.expirationDate:Date().addingTimeInterval(30)])
    }
    private static let failed = "Ward couldn't complete this request. Check your details and connection."
    // In order, off the path that shows the vault.
    private static let publishing = DispatchQueue(label:"Ward.identities",qos:.utility)
    private var gate: Gate?
    private let index = Bundle.main.url(forResource:"index",withExtension:"html",subdirectory:"shared")
    private var initial = true
    private var web: WKWebView?
    private var timeout: Task<Void,Never>?
    private var task: Task<Void,Never>?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Gate.bg
        guard let index else { return }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.userContentController.add(self,name:"ward")
        let browser = WKWebView(frame:.zero,configuration:config)
        browser.navigationDelegate = self
        browser.allowsLinkPreview = false
        browser.isOpaque = false
        browser.backgroundColor = .clear
        browser.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(browser)
        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([browser.topAnchor.constraint(equalTo:guide.topAnchor),browser.bottomAnchor.constraint(equalTo:guide.bottomAnchor),
                                     browser.leftAnchor.constraint(equalTo:guide.leftAnchor),browser.rightAnchor.constraint(equalTo:guide.rightAnchor)])
        web = browser
        browser.loadFileURL(index,allowingReadAccessTo:index.deletingLastPathComponent())
        guard (try? Storage.shared())?.hasSnapshot == true else { return }
        let gate = Gate { [weak self] password in self?.unlock(password) }
        gate.frame = view.bounds
        gate.autoresizingMask = [.flexibleWidth,.flexibleHeight]
        view.addSubview(gate)
        self.gate = gate
    }
    // The page may still be loading. Its first list then finds the open vault.
    // If it already drew its locked screen, the empty id tells it to refresh.
    private func unlock(_ password: String?) {
        task = Task { [weak self,session] in
            do {
                _ = try await session.call("unlock",password.map { ["password":$0] } ?? [:])
                guard !Task.isCancelled else { return }
                self?.expire()
                self?.reply(["v":1,"id":"","result":["locked":false]])
            } catch { if !Task.isCancelled { self?.gate?.fail(Self.failed) } }
        }
    }
    private func expire() {
        timeout?.cancel()
        timeout = Task { [weak self,session] in
            do { try await Task.sleep(for:.seconds(120)) } catch { return }
            self?.finishPrompt()
            self?.task?.cancel()
            await session.lock()
            self?.reply(["v":1,"id":"","result":["locked":true]])
        }
    }
    // iOS may end the page's process at any time, mostly in the background.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard web === webView else { return }
        let window = view.window
        close()
        window?.rootViewController = Host()
    }
    func close() {
        finishPrompt()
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
    private func reply(_ message: Object, open: Bool = false) {
        guard open, let gate else {
            web?.callAsyncJavaScript("window.wardReceive(message)",arguments:["message":message],in:nil,in:.page,completionHandler:nil)
            return
        }
        // Uncover the page on the frame that holds the list, not the locked screen under it.
        web?.callAsyncJavaScript("window.wardReceive(message); await new Promise(requestAnimationFrame)",
                                 arguments:["message":message],in:nil,in:.page) { [weak self] _ in
            gate.removeFromSuperview()
            self?.gate = nil
        }
    }
    func userContentController(_ controller: WKUserContentController,didReceive message: WKScriptMessage) {
        guard message.webView === web, web?.url == index, message.frameInfo.isMainFrame,
              let body = message.body as? Object, body["v"] as? Int == 1, let id = body["id"] as? String else { return }
        let action = body.str("action")
        if action == "lock" { finishPrompt(); task?.cancel(); timeout?.cancel() }
        task = Task { [weak self,session] in
            var envelope: Object = ["v":1,"id":id]
            do {
                envelope["result"] = try await session.call(action,body.obj("payload"))
                if ["login","unlock","twoStep"].contains(action), !Task.isCancelled {
                    self?.expire()
                }
            } catch Failure.conflict { envelope["error"] = "This item changed. Sync and try again." }
            catch Failure.locked {
                self?.reply(["v":1,"id":"","result":["locked":true]])
                envelope["error"] = "Unlock Ward again."
            } catch { envelope["error"] = Self.failed }
            if !Task.isCancelled { self?.reply(envelope,open:action == "list" && envelope.obj("result")["locked"] as? Bool == false) }
        }
    }
}
