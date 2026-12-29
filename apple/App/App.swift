import LocalAuthentication
import UIKit
import SwiftUI
import WebKit

@main final class App: UIResponder, UIApplicationDelegate {}

final class Scene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var lastLock: Task<Void,Never>?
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
    func sceneWillResignActive(_ scene: UIScene) {
        (window?.rootViewController as? Host)?.willResignActive()
        obscure(true)
    }
    func sceneDidBecomeActive(_ scene: UIScene) {
        obscure(false)
        (window?.rootViewController as? Host)?.didBecomeActive()
    }
    func sceneDidEnterBackground(_ scene: UIScene) {
        guard let host = window?.rootViewController as? Host else { return }
        if host.vaultOpened {
            lastLock = host.close()
            // A fresh locked page, holding nothing from the vault, so coming back is instant.
            let fresh = Host(waitingFor:lastLock)
            fresh.didEnterBackground()
            window?.rootViewController = fresh
        } else {
            host.didEnterBackground()
        }
    }
    func sceneWillEnterForeground(_ scene: UIScene) {
        if window?.rootViewController == nil { window?.rootViewController = Host(waitingFor:lastLock) }
        (window?.rootViewController as? Host)?.willEnterForeground()
    }
    func sceneDidDisconnect(_ scene: UIScene) { lastLock = (window?.rootViewController as? Host)?.close() }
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
    private lazy var session = Session(storage:Storage.shared,publish:{ Publisher.shared.publish($0) },prompt:{ [weak self] name in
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
        case .cancelled: return "Cancelled"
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
        case .cancelled: return "cancelled"
        case .invalid: return "invalid"
        case .unsupported: return "unsupported"
        case .changed: return "changed"
        case .server(let code, _): return "http \(code)"
        }
    }
    private(set) var vaultOpened = false
    private var policy = UnlockPolicy(mayAutoPrompt:true)
    private var isActive = false
    private var inBackground = false
    private var closed = false
    private var eligibility: BiometricAvailability?
    private var eligibilityGeneration: UInt64 = 0
    private var eligibilityTask: Task<Void,Never>?
    private var unlockTask: Task<Void,Never>?
    private var priorUnlock: Task<Void,Never>?
    private var activeBiometricContext: LAContext?
    private var requestGeneration: UInt64 = 0
    private var requestTasks: [UUID: Task<Void,Never>] = [:]
    private var lockTask: Task<Void,Never>?
    private var gate: Gate?
    private let index = Bundle.main.url(forResource:"index",withExtension:"html",subdirectory:"shared")
    // /var and /private/var are the same file on a device. Compare the
    // standardized, symlink-free path so a message is never dropped.
    private lazy var entry: URL? = index?.resolvingSymlinksInPath().standardizedFileURL
    private var initial = true
    private var web: WKWebView?
    private var timeout: Task<Void,Never>?

    init(waitingFor previousLock: Task<Void,Never>? = nil) {
        self.lockTask = previousLock
        super.init(nibName:nil,bundle:nil)
    }
    required init?(coder: NSCoder) {
        self.lockTask = nil
        super.init(coder:coder)
    }
    private func queueLock() -> Task<Void,Never> {
        let prior = lockTask
        let next = Task { [session] in
            await prior?.value
            await session.lock()
        }
        lockTask = next
        return next
    }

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
    private func note(for state: BiometricAvailability) -> String? {
        switch state {
        case .renewalDue: return "Enter your master password to keep using \(Storage.biometryName)."
        default: return nil
        }
    }
    private func showGate(biometrics: Bool? = nil, note: String? = nil) {
        guard Storage.hasSnapshot else {
            gate?.removeFromSuperview()
            gate = nil
            return
        }
        let allowBiometrics = biometrics ?? (eligibility == .ready ? true : (eligibility == nil ? Storage.biometrics : false))
        if let gate {
            gate.setBiometricsAvailable(allowBiometrics, note:note)
            return
        }
        let gate = Gate(biometrics:allowBiometrics, biometricName:Storage.biometryName, note:note) { [weak self] password in self?.unlock(password) }
        gate.onPasswordActivity = { [weak self] in self?.policy.didInteractWithPassword() }
        gate.frame = view.bounds
        gate.autoresizingMask = [.flexibleWidth,.flexibleHeight]
        view.addSubview(gate)
        self.gate = gate
    }
    private func cancelUnlock(resetUI: Bool) {
        if let running = unlockTask {
            priorUnlock = running
            running.cancel()
        }
        unlockTask = nil
        activeBiometricContext?.invalidate()
        activeBiometricContext = nil
        if resetUI { gate?.resetControls() }
    }
    private func cancelRequests() {
        requestGeneration &+= 1
        for (_, t) in requestTasks { t.cancel() }
        requestTasks.removeAll()
    }
    private func refreshEligibility(autoPrompt: Bool = true) {
        guard !closed, !inBackground, !vaultOpened, Storage.hasSnapshot, eligibilityTask == nil else { return }
        let previous = lockTask
        let hardware = Storage.biometrics
        eligibilityGeneration &+= 1
        let gen = eligibilityGeneration
        eligibilityTask = Task { [weak self, session] in
            defer {
                Task { @MainActor [weak self] in
                    guard let self, self.eligibilityGeneration == gen else { return }
                    self.eligibilityTask = nil
                }
            }
            await previous?.value
            guard let self, !Task.isCancelled, !self.closed, !self.inBackground, !self.vaultOpened,
                  self.eligibilityGeneration == gen else { return }
            let state = await session.biometricAvailability(hardwareAvailable:hardware)
            let pendingLogin = await session.hasPendingLogin()
            guard !Task.isCancelled, !self.closed, !self.inBackground, !self.vaultOpened,
                  self.eligibilityGeneration == gen else { return }
            self.eligibility = state
            if state == .signedOut || pendingLogin {
                self.gate?.removeFromSuperview()
                self.gate = nil
                return
            }
            self.showGate(biometrics:state == .ready, note:self.note(for:state))
            if autoPrompt { self.attemptAutoBiometric(pendingLogin:false) }
        }
    }
    private func attemptAutoBiometric(pendingLogin: Bool) {
        guard !closed, !inBackground, !vaultOpened, Storage.hasSnapshot, let state = eligibility,
              let gate else { return }
        let sceneActive = view.window?.windowScene?.activationState == .foregroundActive
        guard isActive || sceneActive else { return }
        guard let generation = policy.beginAutoPrompt(isActive:true, hasSnapshot:true, vaultOpened:false,
                                                      hasPendingLogin:pendingLogin,
                                                      biometricsReady:state == .ready,
                                                      isTyping:gate.isPasswordActive) else { return }
        guard gate.beginBiometric() else {
            policy.finishPrompt(generation:generation)
            return
        }
        startUnlock(password:nil, generation:generation)
    }
    func willResignActive() {
        isActive = false
    }
    func didEnterBackground() {
        inBackground = true
        isActive = false
        eligibilityGeneration &+= 1
        eligibilityTask?.cancel()
        eligibilityTask = nil
        policy.didEnterBackground()
        cancelUnlock(resetUI:true)
        gate?.clearStatus()
        eligibility = nil
    }
    func willEnterForeground() {
        guard inBackground else { return }
        inBackground = false
        policy.willEnterForeground()
    }
    func didBecomeActive() {
        isActive = true
        inBackground = false
        // Ward may have been turned on in Settings beside the open vault.
        if !closed, vaultOpened { Task { [session] in await session.republish() } }
        guard !closed, !vaultOpened, Storage.hasSnapshot else { return }
        if eligibility == nil {
            refreshEligibility()
            return
        }
        if let gate, policy.mayAutoPrompt {
            Task { [weak self, session] in
                let pendingLogin = await session.hasPendingLogin()
                guard let self, !self.closed, !self.inBackground, !self.vaultOpened, self.gate === gate else { return }
                self.attemptAutoBiometric(pendingLogin:pendingLogin)
            }
        }
    }
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Gate.bg
        mountWebView()
        guard Storage.hasSnapshot else { return }
        showGate()
        if !inBackground { refreshEligibility() }
    }
    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if view.window?.windowScene?.activationState == .foregroundActive {
            isActive = true
            if !vaultOpened && Storage.hasSnapshot && eligibility != nil && policy.mayAutoPrompt {
                Task { [weak self, session] in
                    let pendingLogin = await session.hasPendingLogin()
                    guard let self, !self.closed, !self.inBackground, !self.vaultOpened else { return }
                    self.attemptAutoBiometric(pendingLogin:pendingLogin)
                }
            }
        }
    }
    private func lockedMessage() -> Object {
        ["v":1,"id":"","result":["locked":true,"signedOut":!Storage.hasSnapshot]]
    }
    // The page may still be loading. Its first list then finds the open vault.
    // If it already drew its locked screen, the empty id tells it to refresh.
    private func unlock(_ password: String?) {
        guard !closed, !vaultOpened else { return }
        guard let generation = policy.beginManualPrompt() else { return }
        startUnlock(password:password, generation:generation)
    }
    private func startUnlock(password: String?, generation: UInt64) {
        cancelUnlock(resetUI:false)
        let previous = lockTask
        let oldUnlock = priorUnlock
        priorUnlock = nil
        let context = password == nil ? LAContext() : nil
        activeBiometricContext = context
        unlockTask = Task { [weak self, session] in
            await oldUnlock?.value
            await previous?.value
            do {
                let unlockedEpoch: Int
                if let password {
                    unlockedEpoch = try await session.unlockPassword(password)
                } else {
                    unlockedEpoch = try await session.unlockBiometric(context:context)
                }
                guard let self, !Task.isCancelled, !self.closed, self.policy.isCurrent(generation:generation) else {
                    await session.lock(ifVaultEpoch:unlockedEpoch)
                    return
                }
                if self.activeBiometricContext === context { self.activeBiometricContext = nil }
                self.unlockTask = nil
                if self.inBackground || UIApplication.shared.applicationState == .background {
                    let window = self.view.window
                    let lockTask = self.close()
                    let fresh = Host(waitingFor:lockTask)
                    fresh.didEnterBackground()
                    window?.rootViewController = fresh
                    return
                }
                if password != nil { self.eligibility = nil }
                self.policy.finishPrompt(generation:generation)
                self.vaultOpened = true
                self.expire()
                self.reply(["v":1,"id":"","result":["locked":false]])
            } catch {
                guard let self, !Task.isCancelled, !self.closed, self.policy.isCurrent(generation:generation) else { return }
                if self.activeBiometricContext === context { self.activeBiometricContext = nil }
                self.unlockTask = nil
                self.policy.finishPrompt(generation:generation)
                if case Failure.cancelled = error {
                    wardAuth.info("unlock cancelled")
                    self.gate?.fail("Cancelled", muted:true)
                    return
                }
                if password == nil {
                    if case Failure.authentication = error {
                        let actual = await session.biometricAvailability(hardwareAvailable:Storage.biometrics)
                        guard !Task.isCancelled, !self.closed, !self.inBackground, !self.vaultOpened,
                              self.policy.isCurrent(generation:generation) else { return }
                        self.eligibility = actual
                        self.showGate(biometrics:actual == .ready, note:self.note(for:actual))
                        wardAuth.error("unlock failed: \(Self.kind(error), privacy: .public)")
                        if actual == .renewalDue {
                            self.gate?.resetControls()
                            self.gate?.clearStatus()
                        } else if actual == .ready {
                            self.gate?.fail("Couldn't unlock with \(Storage.biometryName). Try again or enter your master password.")
                        } else {
                            self.gate?.fail("Couldn't unlock with \(Storage.biometryName). Enter your master password.")
                        }
                        return
                    } else if case Failure.invalid = error {
                        self.eligibility = .notEnrolled
                        self.showGate(biometrics:false, note:nil)
                        wardAuth.error("unlock failed: \(Self.kind(error), privacy: .public)")
                        self.gate?.fail("Couldn't unlock with \(Storage.biometryName). Enter your master password.")
                        return
                    }
                    wardAuth.error("unlock failed: \(Self.kind(error), privacy: .public)")
                    let message: String
                    if case Failure.locked = error {
                        message = "Couldn't unlock with \(Storage.biometryName). Try again or enter your master password."
                    } else {
                        message = error is Failure ? Self.message(error) : "Couldn't unlock with \(Storage.biometryName). Try again or enter your master password."
                    }
                    self.gate?.fail(message)
                    return
                }
                wardAuth.error("unlock failed: \(Self.kind(error), privacy: .public)")
                self.gate?.fail(Self.message(error))
            }
        }
    }
    private func expire(after duration: Duration = .seconds(120)) {
        timeout?.cancel()
        timeout = Task { [weak self,session] in
            do { try await Task.sleep(for:duration) } catch { return }
            guard let self, !self.closed else { return }
            self.dismiss(animated:false)
            self.finishPrompt()
            self.policy.didLock(explicit:false)
            self.cancelUnlock(resetUI:true)
            self.cancelRequests()
            let wasOpened = self.vaultOpened
            self.vaultOpened = false
            await self.queueLock().value
            guard !self.closed else { return }
            if wasOpened && Storage.hasSnapshot {
                self.showGate(biometrics:self.eligibility == .ready ? true : nil, note:self.eligibility.flatMap { self.note(for:$0) })
                self.gate?.clearStatus()
                if self.eligibility == nil { self.refreshEligibility(autoPrompt:false) }
            }
            self.reply(self.lockedMessage())
        }
    }
    // iOS may end the page's process at any time, mostly in the background.
    // Preserve an active sign-in / two-step session when the vault has not opened yet.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard web === webView else { return }
        if vaultOpened {
            let window = view.window
            let lockTask = close()
            let fresh = Host(waitingFor:lockTask)
            if inBackground || UIApplication.shared.applicationState == .background {
                fresh.didEnterBackground()
            }
            window?.rootViewController = fresh
        } else {
            mountWebView()
        }
    }
    @discardableResult func close() -> Task<Void,Never> {
        closed = true
        eligibilityGeneration &+= 1
        eligibilityTask?.cancel()
        eligibilityTask = nil
        dismiss(animated:false)
        finishPrompt()
        policy.didEnterBackground()
        cancelUnlock(resetUI:false)
        cancelRequests()
        timeout?.cancel()
        web?.configuration.userContentController.removeScriptMessageHandler(forName:"ward")
        web?.removeFromSuperview()
        web = nil
        return queueLock()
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
            guard let self, !self.closed, self.vaultOpened, self.gate === gate else { return }
            gate.removeFromSuperview()
            self.gate = nil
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
        if action == "lock" {
            dismiss(animated:false)
            finishPrompt()
            policy.didLock(explicit:true)
            cancelUnlock(resetUI:true)
            cancelRequests()
            timeout?.cancel()
            vaultOpened = false
            if Storage.hasSnapshot {
                showGate(biometrics:eligibility == .ready ? true : nil, note:eligibility.flatMap { self.note(for:$0) })
                gate?.clearStatus()
                if eligibility == nil { refreshEligibility(autoPrompt:false) }
            }
            let reqGen = requestGeneration
            let queued = queueLock()
            Task { [weak self] in
                await queued.value
                guard let self, !self.closed, self.requestGeneration == reqGen else { return }
                self.reply(["v":1,"id":id,"result":[:]])
            }
            return
        }
        if action == "unlock", unlockTask != nil {
            reply(["v":1,"id":id,"error":Self.message(Failure.changed)])
            return
        }
        let key = UUID()
        let reqGen = requestGeneration
        let task = Task { [weak self,session] in
            defer { Task { @MainActor [weak self] in self?.requestTasks.removeValue(forKey:key) } }
            var envelope: Object = ["v":1,"id":id]
            do {
                let result = try await session.call(action,body.obj("payload"))
                if action == "openSend" {
                    guard let self, !self.closed, self.requestGeneration == reqGen, self.vaultOpened,
                          !Task.isCancelled, self.presentedViewController == nil,
                          UIApplication.shared.applicationState == .active else { throw Failure.locked }
                    let screen = SendScreen(session:session, note:result)
                    self.present(UIHostingController(rootView:screen),animated:true)
                    envelope["result"] = Object()
                } else { envelope["result"] = result }
                if ["login","unlock","twoStep"].contains(action), !Task.isCancelled {
                    if result["challenge"] != nil {
                        self?.expire(after:.seconds(300))
                    } else {
                        guard let self, !self.closed, self.requestGeneration == reqGen else { return }
                        if action != "unlock" || body.obj("payload")["password"] != nil {
                            self.eligibility = nil
                        }
                        self.vaultOpened = true
                        if self.inBackground || UIApplication.shared.applicationState == .background {
                            let window = self.view.window
                            let lockTask = self.close()
                            let fresh = Host(waitingFor:lockTask)
                            fresh.didEnterBackground()
                            window?.rootViewController = fresh
                            return
                        }
                        self.expire()
                    }
                } else if action == "list", result["locked"] as? Bool == false, !Task.isCancelled {
                    guard let self, !self.closed, self.requestGeneration == reqGen else { return }
                    self.vaultOpened = true
                }
            } catch Failure.conflict { envelope["error"] = Self.message(Failure.conflict) }
            catch Failure.locked {
                if let message = self?.lockedMessage() { self?.reply(message) }
                envelope["error"] = Self.message(Failure.locked)
            } catch {
                wardAuth.error("\(action, privacy: .public) failed: \(Self.kind(error), privacy: .public)")
                envelope["error"] = Self.message(error)
            }
            if !Task.isCancelled, let self, !self.closed, self.requestGeneration == reqGen {
                self.reply(envelope,open:action == "list" && envelope.obj("result")["locked"] as? Bool == false)
            }
        }
        requestTasks[key] = task
    }
}
