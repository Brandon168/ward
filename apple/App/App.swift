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
    private lazy var session = Session(storage:Storage.shared,publish:{ $0.publish() },prompt:{ [weak self] name in
        guard let self else { throw Failure.locked }
        return try await self.confirm(name)
    }) { text in
        UIPasteboard.general.setItems([["public.utf8-plain-text":text]],options:[.localOnly:true,.expirationDate:Date().addingTimeInterval(30)])
    }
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
    private func reply(_ message: Object) {
        web?.callAsyncJavaScript("window.wardReceive(message)",arguments:["message":message],in:nil,in:.page,completionHandler:nil)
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
                    self?.timeout?.cancel()
                    self?.timeout = Task { [weak self] in
                        do { try await Task.sleep(for:.seconds(120)) } catch { return }
                        self?.finishPrompt()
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
