import UIKit
import SwiftUI
import WebKit

@main final class App: UIResponder, UIApplicationDelegate {}

final class Scene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene:scene)
        window.backgroundColor = Gate.bg
        self.window = window
        window.rootViewController = Host()
        window.makeKeyAndVisible()
    }
    private func obscure(_ hidden: Bool) {
        var controller = window?.rootViewController
        while let current = controller {
            current.viewIfLoaded?.isHidden = hidden
            controller = current.presentedViewController
        }
    }
    func sceneWillResignActive(_ scene: UIScene) { obscure(true) }
    func sceneDidBecomeActive(_ scene: UIScene) { obscure(false) }
    func sceneDidEnterBackground(_ scene: UIScene) {
        guard let host = window?.rootViewController as? Host, host.vaultOpened else { return }
        host.close()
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
    // A plain message for each failure kind. Never built from server text, so
    // nothing a server sends can reach the screen or the log.
    private static func message(_ error: Error) -> String {
        guard let failure = error as? Failure else { return failed }
        switch failure {
        case .conflict: return "This item changed. Sync and try again."
        case .locked: return "Unlock Ward again."
        case .address: return "Check the server address. Use an address like https://vault.example.com."
        case .kdfUnsupported: return "This server uses a key derivation setting Ward can't use."
        case .twoStepUnsupported: return "This server asks for a two-step method Ward can't finish here, such as a security key or Duo. Use an authenticator app, email code or YubiKey OTP."
        case .twoStepCode: return "That two-step code wasn't accepted. Try again."
        case .rejected: return "The server rejected that email or master password."
        case .network: return "Ward couldn't reach the server. Check the address and your connection."
        case .keychain: return "Ward couldn't open its secure storage. Check that the App Group and Keychain are available."
        case .decrypt: return "Ward couldn't decrypt the vault. Check the master password and try again."
        case .authentication: return "Ward couldn't unlock. Check your master password, or sign in again."
        case .invalid: return "Check the server address, email and master password."
        case .server(let code, let reason):
            return reason.isEmpty ? "The server answered with HTTP \(code). Check the address and try again."
                                  : "The server answered with HTTP \(code): \(reason)"
        default: return failed
        }
    }
    // The error kind only: no associated values that could carry data.
    private static func kind(_ error: Error) -> String {
        guard let failure = error as? Failure else { return "unexpected" }
        switch failure {
        case .conflict: return "conflict"
        case .locked: return "locked"
        case .address: return "address"
        case .kdfUnsupported: return "kdf"
        case .twoStepUnsupported: return "two-step unsupported"
        case .twoStepCode: return "two-step code"
        case .rejected: return "rejected"
        case .network: return "network"
        case .keychain: return "keychain"
        case .decrypt: return "decrypt"
        case .authentication: return "authentication"
        case .invalid: return "invalid"
        case .unsupported: return "unsupported"
        case .changed: return "changed"
        case .server(let code, _): return "http \(code)"
        }
    }
    private static let publishing = DispatchQueue(label:"Ward.identities",qos:.utility)
    private(set) var vaultOpened = false
    private var gate: Gate?
    private let index = Bundle.main.url(forResource:"index",withExtension:"html",subdirectory:"shared")
    // /var and /private/var are the same file on a device. Compare the
    // standardized, symlink-free path so a message is never dropped.
    private lazy var entry: URL? = index?.resolvingSymlinksInPath().standardizedFileURL
    private var initial = true
    private var web: WKWebView?
    private var timeout: Task<Void,Never>?
    private var task: Task<Void,Never>?

    private func mountWebView() {
        guard let index else { return }
        web?.configuration.userContentController.removeScriptMessageHandler(forName:"ward")
        web?.removeFromSuperview()
        initial = true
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
        view.insertSubview(browser,at:0)
        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([browser.topAnchor.constraint(equalTo:guide.topAnchor),browser.bottomAnchor.constraint(equalTo:guide.bottomAnchor),
                                     browser.leftAnchor.constraint(equalTo:guide.leftAnchor),browser.rightAnchor.constraint(equalTo:guide.rightAnchor)])
        web = browser
        browser.loadFileURL(index,allowingReadAccessTo:index.deletingLastPathComponent())
    }
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Gate.bg
        mountWebView()
        guard Storage.hasSnapshot else { return }
        let gate = Gate { [weak self] password in self?.unlock(password) }
        gate.frame = view.bounds
        gate.autoresizingMask = [.flexibleWidth,.flexibleHeight]
        view.addSubview(gate)
        self.gate = gate
    }
    private func lockedMessage() -> Object {
        ["v":1,"id":"","result":["locked":true,"signedOut":!Storage.hasSnapshot]]
    }
    // The page may still be loading. Its first list then finds the open vault.
    // If it already drew its locked screen, the empty id tells it to refresh.
    private func unlock(_ password: String?) {
        task = Task { [weak self,session] in
            do {
                _ = try await session.call("unlock",password.map { ["password":$0] } ?? [:])
                guard !Task.isCancelled else { return }
                self?.vaultOpened = true
                self?.expire()
                self?.reply(["v":1,"id":"","result":["locked":false]])
            } catch {
                if !Task.isCancelled {
                    wardAuth.error("unlock failed: \(Self.kind(error), privacy: .public)")
                    self?.gate?.fail(Self.message(error))
                }
            }
        }
    }
    private func expire(after duration: Duration = .seconds(120)) {
        timeout?.cancel()
        timeout = Task { [weak self,session] in
            do { try await Task.sleep(for:duration) } catch { return }
            self?.dismiss(animated:false)
            self?.finishPrompt()
            self?.task?.cancel()
            await session.lock()
            if let message = self?.lockedMessage() { self?.reply(message) }
        }
    }
    // iOS may end the page's process at any time, mostly in the background.
    // Preserve an active sign-in / two-step session when the vault has not opened yet.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard web === webView else { return }
        if vaultOpened {
            let window = view.window
            close()
            window?.rootViewController = Host()
        } else {
            mountWebView()
        }
    }
    func close() {
        dismiss(animated:false)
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
        let target = action.request.url?.resolvingSymlinksInPath().standardizedFileURL
        guard initial, action.targetFrame?.isMainFrame == true, target != nil, target == entry else { decisionHandler(.cancel); return }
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
        guard message.webView === web, message.webView?.url?.resolvingSymlinksInPath().standardizedFileURL == entry,
              entry != nil, message.frameInfo.isMainFrame,
              let body = message.body as? Object, body["v"] as? Int == 1, let id = body["id"] as? String else {
            wardAuth.error("script message dropped")
            return
        }
        let action = body.str("action")
        if action == "lock" { dismiss(animated:false); finishPrompt(); task?.cancel(); timeout?.cancel() }
        task = Task { [weak self,session] in
            var envelope: Object = ["v":1,"id":id]
            do {
                let result = try await session.call(action,body.obj("payload"))
                if action == "openSend" {
                    guard let self, self.vaultOpened, !Task.isCancelled, self.presentedViewController == nil,
                          UIApplication.shared.applicationState == .active else { throw Failure.locked }
                    let screen = SendScreen(session:session, note:result)
                    self.present(UIHostingController(rootView:screen),animated:true)
                    envelope["result"] = Object()
                } else { envelope["result"] = result }
                if ["login","unlock","twoStep"].contains(action), !Task.isCancelled {
                    if result["challenge"] != nil {
                        self?.expire(after:.seconds(300))
                    } else {
                        self?.vaultOpened = true
                        if UIApplication.shared.applicationState == .background {
                            let window = self?.view.window
                            self?.close()
                            window?.rootViewController = Host()
                            return
                        }
                        self?.expire()
                    }
                } else if action == "list", result["locked"] as? Bool == false, !Task.isCancelled {
                    self?.vaultOpened = true
                }
            } catch Failure.conflict { envelope["error"] = Self.message(Failure.conflict) }
            catch Failure.locked {
                if let message = self?.lockedMessage() { self?.reply(message) }
                envelope["error"] = Self.message(Failure.locked)
            } catch {
                wardAuth.error("\(action, privacy: .public) failed: \(Self.kind(error), privacy: .public)")
                envelope["error"] = Self.message(error)
            }
            if !Task.isCancelled { self?.reply(envelope,open:action == "list" && envelope.obj("result")["locked"] as? Bool == false) }
        }
    }
}
