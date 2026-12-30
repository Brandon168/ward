import LocalAuthentication
import UIKit
import SwiftUI
import WebKit

private struct OcclusionProbe: View {
    let onChange: ([DuoLayout.Box]) -> Void
    var body: some View {
        Color.clear
            .onGeometryChange(for: [DuoLayout.Box].self) { proxy in
                guard #available(iOS 27.1, *) else { return [] }
                return proxy.reservedRegions(kind: .occlusion)
                    .filter { $0.isActive && !$0.frame.isEmpty }
                    .map { DuoLayout.Box(minX: $0.frame.minX, minY: $0.frame.minY, maxX: $0.frame.maxX, maxY: $0.frame.maxY) }
            } action: { boxes in
                onChange(boxes)
            }
            .ignoresSafeArea()
    }
}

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
    private(set) var vaultOpened = false {
        didSet { if vaultOpened, !oldValue { checkForUpdate() } }
    }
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
    private var dismissingGate: Gate?
    private static let builtIn = Bundle.main.url(forResource:"index",withExtension:"html",subdirectory:"shared")
        .map { Page(version:setting("WardUIVersion").flatMap(Int.init) ?? 0,index:$0,downloaded:false) }
    private static func setting(_ name: String) -> String? { Bundle.main.object(forInfoDictionaryKey:name) as? String }
    private static let updates: Updates? = {
        guard let builtIn, let key = setting("WardUIKey"), let source = setting("WardUIURL"), let host = setting("WardUIHost").flatMap(Int.init),
              var root = try? FileManager.default.url(for:.applicationSupportDirectory,in:.userDomainMask,appropriateFor:nil,create:true)
                .appendingPathComponent("UI",isDirectory:true) else { return nil }
        try? FileManager.default.createDirectory(at:root,withIntermediateDirectories:true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? root.setResourceValues(values)
        return Updates(builtIn:builtIn,host:host,key:key,source:source,root:root,defaults:.standard)
    }()
    // The verified page in this web view, and the only address trusted in it.
    private var page: Page?
    // /var and /private/var are the same file on a device. Compare the
    // standardized, symlink-free path so a message is never dropped.
    private var entry: URL?
    // What a downloaded page has done so far: asked for the list, drawn its
    // locked screen, drawn the open list.
    private var asked = false
    private var proven: (locked: Bool, open: Bool) = (false,false)
    private var watch: Task<Void,Never>?
    private var initial = true
    private var web: WKWebView?
    private var webLoaded = false
    private var probeController: UIHostingController<OcclusionProbe>?
    private var occlusions: [DuoLayout.Box] = []
    private var lastPushedLayout: DuoLayout?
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

    // Off the way of opening: it starts once the vault is open, or on the sign-in screen.
    private func checkForUpdate() {
        guard let updates = Self.updates else { return }
        Task.detached(priority:.background) {
            try? await Task.sleep(for:.seconds(1))
            await updates.check()
        }
    }
    // A downloaded page that never asks for the list, hangs, or can't draw what
    // it gets gives way to the built-in copy. Only time on screen counts.
    private func expectPage(_ browser: WKWebView) {
        watch?.cancel()
        guard page?.downloaded == true else { return }
        watch = Task { [weak self, weak browser] in
            var left = 40
            while left > 0 {
                do { try await Task.sleep(for:.milliseconds(250)) } catch { return }
                guard let self, let browser, self.web === browser else { return }
                if UIApplication.shared.applicationState == .active { left -= 1 }
            }
            if let self, let browser { self.abandon(browser) }
        }
    }
    private func abandon(_ browser: WKWebView) {
        guard !closed, web === browser, let page, page.downloaded else { return }
        Self.updates?.reject(page)
        cancelRequests()
        mountWebView()
    }
    private func mountOcclusionProbe() {
        guard probeController == nil else { return }
        let probe = UIHostingController(rootView: OcclusionProbe { [weak self] boxes in
            guard let self, self.occlusions != boxes else { return }
            self.occlusions = boxes
            self.pushLayout()
        })
        probe.view.backgroundColor = .clear
        probe.view.isUserInteractionEnabled = false
        probe.view.translatesAutoresizingMaskIntoConstraints = false
        addChild(probe)
        view.insertSubview(probe.view, at: 0)
        NSLayoutConstraint.activate([
            probe.view.topAnchor.constraint(equalTo: view.topAnchor),
            probe.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            probe.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            probe.view.trailingAnchor.constraint(equalTo: view.trailingAnchor)
        ])
        probe.didMove(toParent: self)
        probeController = probe
    }
    private func currentLayout() -> DuoLayout {
        let size = view.bounds.size
        let insets = view.safeAreaInsets
        return DuoLayout(width: size.width, height: size.height,
                         top: insets.top, right: insets.right, bottom: insets.bottom, left: insets.left,
                         occlusions: occlusions)
    }
    private func pushLayout(force: Bool = false) {
        let layout = currentLayout()
        gate?.applyLayout(layout)
        guard webLoaded, let web, !closed else { return }
        guard force || layout != lastPushedLayout else { return }
        lastPushedLayout = layout
        web.callAsyncJavaScript("""
            const r = document.documentElement;
            if (!r) return;
            const px = n => `${Math.round(Number(n) || 0)}px`;
            r.style.setProperty('--sa-top', px(m.top));
            r.style.setProperty('--sa-right', px(m.right));
            r.style.setProperty('--sa-bottom', px(m.bottom));
            r.style.setProperty('--sa-left', px(m.left));
            r.style.setProperty('--duo-rail', px(m.railWidth));
            r.style.setProperty('--duo-rail-top', px(m.railTop));
            r.style.setProperty('--duo-rail-bottom', px(m.railBottom));
            r.style.setProperty('--duo-band-lift', px(m.bandLift));
            r.style.setProperty('--duo-band-trailing', px(m.bandTrailing));
            r.dataset.duoRail = String(m.railSide || '');
            if (typeof window.wardLayout === 'function') window.wardLayout(m);
            """, arguments: ["m": layout.payload], in: nil, in: .page, completionHandler: nil)
    }
    private func mountWebView() {
        guard let page = Self.updates?.page() ?? Self.builtIn else { return }
        let index = page.index
        self.page = page
        entry = index.resolvingSymlinksInPath().standardizedFileURL
        web?.configuration.userContentController.removeScriptMessageHandler(forName:"ward")
        web?.removeFromSuperview()
        initial = true
        webLoaded = false
        lastPushedLayout = nil
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.userContentController.add(self,name:"ward")
        let browser = WKWebView(frame:.zero,configuration:config)
        browser.navigationDelegate = self
        browser.allowsLinkPreview = false
        browser.isOpaque = false
        browser.backgroundColor = .clear
        browser.scrollView.contentInsetAdjustmentBehavior = .never
        browser.translatesAutoresizingMaskIntoConstraints = false
        if let gate {
            view.insertSubview(browser, belowSubview: gate)
        } else if let probeView = probeController?.view {
            view.insertSubview(browser, aboveSubview: probeView)
        } else {
            view.insertSubview(browser, at: 0)
        }
        NSLayoutConstraint.activate([
            browser.topAnchor.constraint(equalTo: view.topAnchor),
            browser.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            browser.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            browser.trailingAnchor.constraint(equalTo: view.trailingAnchor)
        ])
        web = browser
        asked = false
        proven = (false,false)
        expectPage(browser)
        browser.loadFileURL(index,allowingReadAccessTo:index.deletingLastPathComponent())
    }
    private func note(for state: BiometricAvailability) -> String? {
        switch state {
        case .renewalDue: return "Enter your master password to keep using \(Storage.biometryName)."
        default: return nil
        }
    }
    private func cancelDismissingGate() {
        guard let outgoing = dismissingGate else { return }
        dismissingGate = nil
        outgoing.cancelUnlockAnimation()
        outgoing.removeFromSuperview()
    }
    private func dismissGate(_ gate: Gate) {
        guard self.gate === gate else { return }
        cancelDismissingGate()
        self.gate = nil
        if UIAccessibility.isReduceMotionEnabled {
            gate.cancelUnlockAnimation()
            gate.removeFromSuperview()
            return
        }
        dismissingGate = gate
        gate.dismissUnlocked { [weak self, weak gate] in
            guard let self, let gate, self.dismissingGate === gate else { return }
            self.dismissingGate = nil
            gate.removeFromSuperview()
        }
    }
    private func showGate(biometrics: Bool? = nil, note: String? = nil) {
        cancelDismissingGate()
        guard Storage.hasSnapshot else {
            gate?.cancelUnlockAnimation()
            gate?.removeFromSuperview()
            gate = nil
            return
        }
        let allowBiometrics = biometrics ?? (eligibility == .ready ? true : (eligibility == nil ? Storage.biometrics : false))
        if let gate {
            gate.cancelUnlockAnimation()
            gate.setBiometricsAvailable(allowBiometrics, note:note)
            return
        }
        let gate = Gate(biometrics:allowBiometrics, biometricName:Storage.biometryName, note:note) { [weak self] password in self?.unlock(password) }
        gate.onPasswordActivity = { [weak self] in self?.policy.didInteractWithPassword() }
        gate.frame = view.bounds
        gate.autoresizingMask = [.flexibleWidth,.flexibleHeight]
        gate.applyLayout(currentLayout())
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
        // Behind the native locked screen the page holds nothing yet, so a new one can take over.
        if gate != nil, !vaultOpened, unlockTask == nil, let page, Self.updates?.hasNewer(than:page) == true { mountWebView() }
    }
    func didBecomeActive() {
        isActive = true
        inBackground = false
        if !closed, !Storage.hasSnapshot { checkForUpdate() }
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
        mountOcclusionProbe()
        mountWebView()
        guard Storage.hasSnapshot else { return }
        showGate()
        if !inBackground { refreshEligibility() }
    }
    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        pushLayout()
    }
    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        pushLayout()
    }
    override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        coordinator.animate(alongsideTransition: { [weak self] _ in
            self?.pushLayout()
        }, completion: { [weak self] _ in
            self?.pushLayout()
        })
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
                Haptic.success()
                self.gate?.playUnlockPop()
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
        timeout = Task { [weak self] in
            do { try await Task.sleep(for:duration) } catch { return }
            guard let self, !self.closed else { return }
            self.dismiss(animated:false)
            self.finishPrompt()
            self.policy.didLock(explicit:false)
            self.cancelUnlock(resetUI:true)
            self.cancelRequests()
            let wasOpened = self.vaultOpened
            self.vaultOpened = false
            self.cancelDismissingGate()
            self.gate?.cancelUnlockAnimation()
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
        } else if page?.downloaded == true, !proven.locked, UIApplication.shared.applicationState == .active {
            abandon(webView)
        } else {
            mountWebView()
        }
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard web === webView else { return }
        webLoaded = true
        pushLayout(force: true)
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { loadFailed(webView) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { loadFailed(webView) }
    private func loadFailed(_ webView: WKWebView) {
        if !asked { abandon(webView) }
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
        watch?.cancel()
        cancelDismissingGate()
        gate?.cancelUnlockAnimation()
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
    private func reply(_ message: Object, open: Bool = false, list: Bool = false) {
        let proving = list && page?.downloaded == true && !(open ? proven.open : proven.locked)
        guard proving || open && gate != nil, let web else {
            web?.callAsyncJavaScript("window.wardReceive(message)",arguments:["message":message],in:nil,in:.page,completionHandler:nil)
            return
        }
        let gate = gate
        // Uncover the page on the frame that holds the list, not the locked screen under it.
        // The list marks itself when drawn (host.md). Every other screen has a control.
        // The page may skip this reply for a newer one, so a new page gets a moment.
        if proving { expectPage(web) }
        web.callAsyncJavaScript("""
            window.wardReceive(message);
            const drawn = () => open ? performance.getEntriesByName('ward:list').length > 0 : !!document.querySelector('#app button, #app input');
            const end = performance.now() + wait;
            do await new Promise(requestAnimationFrame); while (!drawn() && performance.now() < end);
            return drawn();
            """,arguments:["message":message,"open":open,"wait":proving ? 3000 : 0],in:nil,in:.page) { [weak self,weak web] result in
            guard let self, !self.closed, let web, self.web === web else { return }
            if proving {
                self.watch?.cancel()
                // Locked again meanwhile: the page dropped the list, which says nothing about it.
                guard !open || self.vaultOpened else { return }
                guard case .success(let drawn) = result, drawn as? Bool == true else { return self.abandon(web) }
                if open { self.proven.open = true } else { self.proven.locked = true }
            }
            guard open, self.vaultOpened, let gate, self.gate === gate else { return }
            self.dismissGate(gate)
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
        if action == "haptic" {
            Haptic.fire(body.obj("payload").str("style"))
            reply(["v":1,"id":id,"result":[:]])
            return
        }
        if !asked, action == "list" {
            asked = true
            watch?.cancel()
            webLoaded = true
            if lastPushedLayout == nil { pushLayout(force: true) }
        }
        if action == "lock" {
            dismiss(animated:false)
            finishPrompt()
            policy.didLock(explicit:true)
            cancelUnlock(resetUI:true)
            cancelRequests()
            timeout?.cancel()
            vaultOpened = false
            cancelDismissingGate()
            gate?.cancelUnlockAnimation()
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
                    let host = UIHostingController(rootView:screen)
                    host.view.backgroundColor = Gate.bg
                    self.present(host,animated:true)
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
                        Haptic.success()
                        self.gate?.playUnlockPop()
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
                let authFailure: Bool = {
                    if case Failure.cancelled = error { return false }
                    if ["login","unlock","twoStep"].contains(action) { return true }
                    if case Failure.authentication = error { return true }
                    return false
                }()
                if authFailure { Haptic.error() }
                envelope["error"] = Self.message(error)
            }
            if !Task.isCancelled, let self, !self.closed, self.requestGeneration == reqGen {
                self.reply(envelope,open:action == "list" && envelope.obj("result")["locked"] as? Bool == false,
                           list:action == "list" && envelope["error"] == nil)
            }
        }
        requestTasks[key] = task
    }
}
