import LocalAuthentication
import UIKit
import SwiftUI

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

@main final class App: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        Session.forgetFiles()
        return true
    }
}

// Reports touches so reading keeps an open vault open, and dismisses the search keyboard on a tap outside inputs.
private final class ActivityWindow: UIWindow {
    private var tapStart: CGPoint?
    private var tapKept = false

    override func sendEvent(_ event: UIEvent) {
        if event.type == .touches, let host = rootViewController as? Host {
            host.active()
            if host.vaultOpened, host.presentedViewController == nil,
               let touches = event.allTouches, touches.count == 1, let touch = touches.first,
               touch.window === self {
                switch touch.phase {
                case .began:
                    tapStart = touch.location(in: self)
                    tapKept = Host.keepsKeyboard(touch)
                case .moved:
                    if let start = tapStart {
                        let p = touch.location(in: self)
                        if hypot(p.x - start.x, p.y - start.y) > 14 { tapStart = nil }
                    }
                case .ended:
                    let shouldDismiss = tapStart != nil && !tapKept
                    tapStart = nil
                    tapKept = false
                    super.sendEvent(event)
                    if shouldDismiss {
                        endEditing(true)
                        dismissKeyboard()
                    }
                    return
                case .cancelled:
                    tapStart = nil
                    tapKept = false
                default:
                    break
                }
            } else {
                tapStart = nil
                tapKept = false
            }
        }
        super.sendEvent(event)
    }
}

final class Scene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var lastLock: Task<Void,Never>?
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = ActivityWindow(windowScene:scene)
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
        if host.vaultOpened && host.lockOnBackground {
            lastLock = host.close()
            // A fresh locked screen, holding nothing from the vault, so coming back is instant.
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

final class Host: UIViewController {
    private var answer: CheckedContinuation<String,Error>?
    private func finishPrompt(_ value: String? = nil) {
        guard let answer else { return }
        self.answer = nil
        if let alert = top as? UIAlertController {
            alert.textFields?.first?.text = nil
            alert.dismiss(animated:false)
        }
        if let value { answer.resume(returning:value) }
        else { answer.resume(throwing:Failure.authentication) }
    }
    private var top: UIViewController {
        var controller: UIViewController = self
        while let next = controller.presentedViewController, !next.isBeingDismissed { controller = next }
        return controller
    }
    private func dismissPrompt() {
        if top is UIAlertController { finishPrompt() }
    }
    private func confirm(_ name: String) async throws -> String {
        guard !closed, vaultOpened, answer == nil, !Task.isCancelled else { throw Failure.locked }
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
            top.present(alert,animated:true)
        }
    }
    private lazy var session = Session(storage:Storage.shared,publish:{ Publisher.shared.publish($0) },prompt:{ [weak self] name in
        guard let self else { throw Failure.locked }
        return try await self.confirm(name)
    },copy:{ text in
        UIPasteboard.general.setItems([["public.utf8-plain-text":text]],options:[.localOnly:true,.expirationDate:Date().addingTimeInterval(30)])
    },unpublish:{ Publisher.shared.clear() })
    private lazy var backend: NativeBackend = {
        let backend = NativeBackend(session)
        backend.onSend = { [weak self] note in self?.showSend(note) }
        backend.onLock = { [weak self] in self?.lockNow(explicit:true) }
        backend.onAccountChange = { [weak self] in self?.accountChanged() }
        backend.onAddAccount = { [weak self] in self?.addAccount() }
        backend.onChange = { [weak self] in self?.settingsChanged() }
        return backend
    }()
    private lazy var model = VaultModel(backend:backend)
    private var vaultView: UIViewController?
    private var signIn: (model: SignInModel, view: UIViewController)?
    private var live: LiveSync?
    private(set) var lockOnBackground = true
    private var touched = ContinuousClock.now
    private var typing: [NSObjectProtocol] = []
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
    private var lockTask: Task<Void,Never>?
    private var gate: Gate?
    private var dismissingGate: Gate?
    private var probeController: UIHostingController<OcclusionProbe>?
    private var occlusions: [DuoLayout.Box] = []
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
    private func pushLayout() { gate?.applyLayout(currentLayout()) }

    private func embed(_ child: UIViewController, below gate: UIView?) {
        addChild(child)
        child.view.frame = view.bounds
        child.view.autoresizingMask = [.flexibleWidth,.flexibleHeight]
        if let gate { view.insertSubview(child.view,belowSubview:gate) } else { view.addSubview(child.view) }
        child.didMove(toParent:self)
    }
    private func remove(_ child: UIViewController) {
        child.willMove(toParent:nil)
        child.view.removeFromSuperview()
        child.removeFromParent()
    }
    private func mountVault() {
        let root = VaultRootView(model:model) { [weak self] in
            // Also reached when the vault was locked from under the screens (AutoFill saved, time ran out).
            WardPalette.bg.ignoresSafeArea().onAppear { self?.lockedScreenShown() }
        }
        let host = UIHostingController(rootView:root)
        host.view.backgroundColor = Gate.bg
        vaultView = host
        embed(host,below:gate)
    }
    static func keepsKeyboard(_ touch: UITouch) -> Bool {
        var current: UIView? = touch.view
        while let view = current {
            if view is UITextField || view is UITextView || view is UISearchBar { return true }
            current = view.superview
        }
        return KeyboardKeepView.contains(touch)
    }
    private func lockedScreenShown() {
        if vaultOpened { lockNow(explicit:false) }
    }

    // MARK: Sign in

    private func showSignIn(adding: Bool, email: String = "", server: String = "") {
        hideSignIn()
        cancelDismissingGate()
        gate?.removeFromSuperview()
        gate = nil
        let form = SignInModel(session:session,message:Self.message,done:{ [weak self] in self?.signedIn() },
                               cancel:{ [weak self] in self?.cancelSignIn() })
        form.canCancel = adding
        form.email = email
        form.server = server
        let host = UIHostingController(rootView:SignInView(model:form,appearance:model.settings.appearance))
        host.view.backgroundColor = Gate.bg
        signIn = (form,host)
        embed(host,below:nil)
    }
    private func hideSignIn() {
        guard let signIn else { return }
        signIn.model.stop()
        remove(signIn.view)
        self.signIn = nil
    }
    private func signedIn() {
        guard !closed else { return }
        if inBackground || UIApplication.shared.applicationState == .background { return restart() }
        hideSignIn()
        eligibility = nil
        opened()
    }
    private func cancelSignIn() {
        hideSignIn()
        let queued = lockTask
        lockTask = Task { [session] in
            await queued?.value
            await session.beginAdding(false)
        }
        accountChanged()
    }

    // MARK: Accounts

    private func addAccount(email: String = "", server: String = "") {
        lockNow(explicit:true,showing:false)
        let queued = lockTask
        lockTask = Task { [session] in
            await queued?.value
            await session.beginAdding(true)
        }
        showSignIn(adding:true,email:email,server:server)
    }
    // Another account is now the active one (or none is left).
    private func accountChanged() {
        lockNow(explicit:true,showing:false)
        eligibility = nil
        policy = UnlockPolicy(mayAutoPrompt:true)
        gate?.removeFromSuperview()
        gate = nil
        guard Storage.hasSnapshot else { return showSignIn(adding:false) }
        showGate()
        refreshEligibility()
    }
    private func gateMenu() {
        Task { [weak self,session] in
            guard let listing = try? await session.accounts(), let self, let gate = self.gate else { return }
            let others = listing.all.filter { $0.id != listing.active?.id }
            var items: [UIMenuElement] = others.map { profile in
                UIAction(title:"\(profile.email) · \(URL(string:profile.server)?.host ?? profile.server)",
                         image:UIImage(systemName:"person.crop.circle")) { [weak self,session] _ in
                    Task {
                        try? await session.select(profile.id)
                        self?.accountChanged()
                    }
                }
            }
            items.append(UIAction(title:"Add account",image:UIImage(systemName:"plus")) { [weak self] _ in self?.addAccount() })
            if let active = listing.active {
                items.append(UIAction(title:"Sign in again",image:UIImage(systemName:"arrow.clockwise")) { [weak self] _ in
                    self?.addAccount(email:active.email,server:active.server)
                })
                items.append(UIAction(title:"Sign out of \(active.email)",image:UIImage(systemName:"rectangle.portrait.and.arrow.right"),
                                      attributes:.destructive) { [weak self] _ in self?.confirmSignOut(active) })
            }
            gate.setAccountMenu(UIMenu(children:items))
        }
    }
    private func confirmSignOut(_ account: AccountProfile) {
        let alert = UIAlertController(title:"Sign out of \(account.email)?",
            message:"Its saved copy and any changes not yet sent leave this device. Your vault on the server isn't changed.",
            preferredStyle:.alert)
        alert.addAction(UIAlertAction(title:"Cancel",style:.cancel))
        alert.addAction(UIAlertAction(title:"Sign out",style:.destructive) { [weak self,session] _ in
            Task {
                do { try await session.signOut(account.id); self?.accountChanged() }
                catch { self?.gate?.fail("Ward couldn't sign out.") }
            }
        })
        top.present(alert,animated:true)
    }

    // MARK: Open vault

    private func opened() {
        vaultOpened = true
        expire()
        Task { [weak self,session,model] in
            let settings = await session.settings()
            await model.load()
            guard let self, !self.closed, self.vaultOpened, model.phase == .open else { return }
            self.lockOnBackground = settings.lockOnBackground
            if let gate = self.gate { self.dismissGate(gate) }
            self.startLive()
            // What waited offline goes now; no connection is not worth a message here.
            try? await session.sync()
            guard !self.closed, self.vaultOpened else { return }
            await model.load()
        }
    }
    private func settingsChanged() {
        Task { [weak self,session] in
            let settings = await session.settings()
            self?.lockOnBackground = settings.lockOnBackground
            self?.expire()
        }
    }
    func active() {
        guard vaultOpened, touched.duration(to:.now) > .seconds(1) else { return }
        touched = .now
        Task { [session] in await session.touch() }
    }
    private func startLive() {
        stopLive()
        let live = LiveSync { [weak self] in
            await MainActor.run { [weak self] in
                guard let self, self.vaultOpened else { return }
                Task { await self.model.refresh() }
            }
        }
        self.live = live
        Task { [session] in
            guard let access = try? await session.liveAccess(), self.live === live else { return } // locked meanwhile
            await live.start(server:access.server,token:{ try await session.liveAccess().token },
                             expired:{ if case Failure.authentication = $0 { return true }; if case Failure.locked = $0 { return true }; return false })
        }
    }
    private func stopLive() {
        guard let live else { return }
        self.live = nil
        Task { await live.stop() }
    }
    private func showSend(_ note: Object) {
        guard !closed, vaultOpened, UIApplication.shared.applicationState == .active else { return }
        let host = UIHostingController(rootView:SendScreen(session:session,note:note))
        host.view.backgroundColor = Gate.bg
        top.present(host,animated:true)
    }
    // Everything from the vault leaves the screen first, then the session forgets it.
    private func lockNow(explicit: Bool, showing: Bool = true) {
        dismissPrompt()
        finishPrompt()
        dismiss(animated:false)
        policy.didLock(explicit:explicit)
        cancelUnlock(resetUI:true)
        timeout?.cancel()
        stopLive()
        vaultOpened = false
        model.didLock()
        Session.forgetFiles()
        cancelDismissingGate()
        gate?.cancelUnlockAnimation()
        gate?.forgetTyped()
        _ = queueLock()
        guard showing, signIn == nil, Storage.hasSnapshot else { return }
        showGate(biometrics:eligibility == .ready ? true : nil, note:eligibility.flatMap { self.note(for:$0) })
        gate?.clearStatus()
        if eligibility == nil { refreshEligibility(autoPrompt:false) }
    }
    // A sign-in or unlock that finished off screen: start again, locked.
    private func restart() {
        let window = view.window
        let lockTask = close()
        let fresh = Host(waitingFor:lockTask)
        fresh.didEnterBackground()
        window?.rootViewController = fresh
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
        gate.onPIN = { [weak self] pin in self?.unlock(pin,pin:true) }
        gate.frame = view.bounds
        gate.autoresizingMask = [.flexibleWidth,.flexibleHeight]
        gate.applyLayout(currentLayout())
        view.addSubview(gate)
        self.gate = gate
        gateMenu()
        Task { [weak self,weak gate,session] in
            let ready = await session.pinReady()
            guard let self, let gate, self.gate === gate else { return }
            gate.setPIN(ready)
        }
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
                  self.eligibilityGeneration == gen, self.signIn == nil else { return }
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
        gate?.forgetTyped()
        eligibility = nil
        stopLive()
    }
    func willEnterForeground() {
        guard inBackground else { return }
        inBackground = false
        policy.willEnterForeground()
        // Left open in the background: the timer still counts.
        if vaultOpened {
            Task { [weak self,session] in
                let left = await session.remaining()
                guard let self, self.vaultOpened else { return }
                if left == .zero { self.lockNow(explicit:false) }
                else {
                    self.startLive()
                    await self.model.refresh()
                }
            }
        }
    }
    func didBecomeActive() {
        isActive = true
        inBackground = false
        // Ward may have been turned on in Settings beside the open vault.
        if !closed, vaultOpened { Task { [session] in await session.republish() } }
        guard !closed, !vaultOpened, signIn == nil, Storage.hasSnapshot else { return }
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
        mountVault()
        for name in [UITextField.textDidChangeNotification,UITextView.textDidChangeNotification] {
            typing.append(NotificationCenter.default.addObserver(forName:name,object:nil,queue:.main) { [weak self] _ in
                MainActor.assumeIsolated { self?.active() }
            })
        }
        guard Storage.hasSnapshot else { return showSignIn(adding:false) }
        showGate()
        if !inBackground { refreshEligibility() }
    }
    deinit { for observer in typing { NotificationCenter.default.removeObserver(observer) } }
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
    private func unlock(_ password: String?, pin: Bool = false) {
        guard !closed, !vaultOpened else { return }
        guard let generation = policy.beginManualPrompt() else { return }
        startUnlock(password:password, pin:pin, generation:generation)
    }
    private func startUnlock(password: String?, pin: Bool = false, generation: UInt64) {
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
                if let password, pin {
                    unlockedEpoch = try await session.unlockPIN(password)
                } else if let password {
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
                Haptic.success()
                self.gate?.playUnlockPop()
                self.opened()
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
                if let failure = error as? PinError {
                    let ready = await session.pinReady()
                    self.gate?.setPIN(ready)
                    self.gate?.fail(Self.pinMessage(failure))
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
    private static func pinMessage(_ error: PinError) -> String {
        switch error {
        case .wrong(let remaining): return remaining == 1 ? "Wrong PIN. 1 try left." : "Wrong PIN. \(remaining) tries left."
        case .wiped: return "Too many wrong PINs. The PIN is removed; enter your master password."
        case .passwordDue: return "Enter your master password to keep using your PIN."
        case .empty: return "Enter your PIN."
        case .notSet: return "Enter your master password."
        }
    }
    // Locks when the session's timer runs out. Use of the app moves it.
    private func expire() {
        timeout?.cancel()
        timeout = Task { [weak self,session] in
            while !Task.isCancelled {
                let left = await session.remaining()
                if left == .zero { break }
                do { try await Task.sleep(for:left + .milliseconds(100)) } catch { return }
            }
            guard !Task.isCancelled, let self, !self.closed, self.vaultOpened else { return }
            self.lockNow(explicit:false)
        }
    }
    @discardableResult func close() -> Task<Void,Never> {
        closed = true
        eligibilityGeneration &+= 1
        eligibilityTask?.cancel()
        eligibilityTask = nil
        dismissPrompt()
        finishPrompt()
        dismiss(animated:false)
        policy.didEnterBackground()
        cancelUnlock(resetUI:false)
        timeout?.cancel()
        stopLive()
        hideSignIn()
        cancelDismissingGate()
        gate?.cancelUnlockAnimation()
        if vaultView != nil {
            model.didLock()
            if let vaultView { remove(vaultView) }
            vaultView = nil
        }
        Session.forgetFiles()
        return queueLock()
    }
}
