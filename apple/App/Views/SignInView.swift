#if os(iOS)
import AuthenticationServices
import SwiftUI

// What the server still wants after the password.
struct TwoStep: Equatable {
    var challenge: String
    var providers: [Int]
    var webauthn = ""
    var server = ""

    static func name(_ provider: Int) -> String {
        switch provider {
        case 0: return "Authenticator app"
        case 1: return "Email code"
        case 3: return "YubiKey OTP"
        case 7: return "Security key"
        case -1: return "New device code"
        default: return "Code"
        }
    }
}

@MainActor @Observable final class SignInModel {
    var server = ""
    var email = ""
    var password = ""
    var code = ""
    var step: TwoStep?
    var provider = 0
    private(set) var busy = false
    var problem: String?
    // Signing in beside an account that stays.
    var canCancel = false

    @ObservationIgnored private let session: Session
    @ObservationIgnored private let message: (Error) -> String
    @ObservationIgnored private let done: () -> Void
    @ObservationIgnored let cancel: () -> Void
    @ObservationIgnored private var securityKey: SecurityKeyRequest?
    @ObservationIgnored private var task: Task<Void, Never>?

    init(session: Session, message: @escaping (Error) -> String, done: @escaping () -> Void, cancel: @escaping () -> Void) {
        self.session = session
        self.message = message
        self.done = done
        self.cancel = cancel
    }
    func stop() {
        task?.cancel()
        securityKey?.cancel()
        securityKey = nil
        password = ""
        code = ""
    }
    func signIn() {
        send("login", ["server": server, "email": email, "password": password])
    }
    func submit() {
        guard let step else { return }
        send("twoStep", ["challenge": step.challenge, "provider": provider, "code": code.trimmingCharacters(in: .whitespaces)])
    }
    func restart() {
        task?.cancel()
        securityKey?.cancel()
        securityKey = nil
        step = nil
        code = ""
        problem = nil
    }
    private func send(_ action: String, _ payload: Object) {
        guard !busy else { return }
        busy = true
        problem = nil
        task = Task {
            defer { busy = false }
            do {
                let result = try await session.call(action, payload)
                guard !Task.isCancelled else { return }
                if let challenge = result["challenge"] as? String {
                    let next = TwoStep(challenge: challenge, providers: result["providers"] as? [Int] ?? [],
                                       webauthn: result.str("webauthn"), server: result.str("server"))
                    step = next
                    provider = next.providers.first ?? 0
                    code = ""
                } else {
                    password = ""
                    code = ""
                    done()
                }
            } catch {
                guard !Task.isCancelled else { return }
                Haptic.error()
                problem = message(error)
                // A wrong code keeps the step; anything else starts over.
                if action == "twoStep", !(await session.hasPendingLogin()) { step = nil }
            }
        }
    }
    func useSecurityKey(_ anchor: ASPresentationAnchor) {
        guard let step, !busy else { return }
        let request = SecurityKeyRequest()
        securityKey = request
        Task {
            do {
                let answer = try await request.run(server: step.server, challenge: step.webauthn, anchor: anchor)
                // Backed out, or asked again, while the key was answering.
                guard securityKey === request, self.step?.challenge == step.challenge else { return }
                code = answer
                submit()
            } catch {
                if let why = error as? Failure, case .cancelled = why { return }
                problem = "The security key didn't answer. Try again or use another method."
            }
        }
    }
}

// Vaultwarden serves Bitwarden's WebAuthn connector page. It runs on the server's own origin, so the key
// works without any domain association, and hands the answer back through the callback scheme.
@MainActor final class SecurityKeyRequest: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?
    private var anchor: ASPresentationAnchor?

    static func url(server: String, challenge: String) throws -> URL {
        let request: Object = ["data": challenge, "headerText": "Ward two-step sign-in", "btnText": "Use security key",
                               "btnReturnText": "Return to Ward", "callbackUri": "bitwarden://webauthn-callback"]
        let data = try request.json().base64EncodedString()
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        guard var parts = URLComponents(string: server + "/webauthn-mobile-connector.html"), parts.scheme == "https",
              let encoded = data.addingPercentEncoding(withAllowedCharacters: allowed) else { throw Failure.invalid }
        parts.percentEncodedQuery = "v=2&data=" + encoded
        guard let url = parts.url else { throw Failure.invalid }
        return url
    }
    func run(server: String, challenge: String, anchor: ASPresentationAnchor) async throws -> String {
        self.anchor = anchor
        let url = try Self.url(server: server, challenge: challenge)
        return try await withCheckedThrowingContinuation { continuation in
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: "bitwarden") { callback, _ in
                let data = callback.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }?
                    .queryItems?.first { $0.name == "data" }?.value
                if let data { continuation.resume(returning: data) }
                else { continuation.resume(throwing: callback == nil ? Failure.cancelled : Failure.authentication) }
            }
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = true
            self.session = session
            if !session.start() { continuation.resume(throwing: Failure.unsupported) }
        }
    }
    func cancel() { session?.cancel() }
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { anchor ?? ASPresentationAnchor() }
}

struct SignInView: View {
    @Bindable var model: SignInModel
    let appearance: Appearance
    @State private var window: UIWindow?

    var body: some View {
        NavigationStack {
            Form {
                header
                if let step = model.step { twoStep(step) } else { account }
                if let problem = model.problem {
                    Section { Text(problem).foregroundStyle(WardPalette.err).wardRow() }
                }
            }
            .wardGrouped()
            .frame(maxWidth: 560)
            .frame(maxWidth: .infinity)
            .background(WardPalette.groupedBg.ignoresSafeArea())
            .toolbar {
                if model.canCancel {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { model.cancel() } }
                }
            }
        }
        .tint(WardPalette.accent)
        .wardAppearance(appearance)
        .background(WindowReader { window = $0 })
    }

    private var header: some View {
        Section {
            VStack(spacing: 10) {
                Image(systemName: "lock.shield")
                    .font(.system(size: 22))
                    .foregroundStyle(.white)
                    .frame(width: 48, height: 48)
                    .background(WardPalette.accent, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .accessibilityHidden(true)
                Text(model.step == nil ? "Sign in to Ward" : "Two-step sign-in")
                    .font(.headline)
                    .accessibilityAddTraits(.isHeader)
            }
            .frame(maxWidth: .infinity)
            .listRowBackground(Color.clear)
        }
    }

    private var account: some View {
        Group {
            Section {
                TextField("Server, e.g. vault.example.com", text: $model.server)
                    .keyboardType(.URL)
                    .textContentType(.URL)
                    .wardRow()
                TextField("Email", text: $model.email)
                    .keyboardType(.emailAddress)
                    .textContentType(.username)
                    .wardRow()
                SecureField("Master password", text: $model.password)
                    .textContentType(.password)
                    .submitLabel(.go)
                    .onSubmit { model.signIn() }
                    .wardRow()
            }
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            Section {
                submitButton("Sign in", enabled: !model.server.isEmpty && !model.email.isEmpty && !model.password.isEmpty) {
                    model.signIn()
                }
            }
        }
    }

    @ViewBuilder private func twoStep(_ step: TwoStep) -> some View {
        if step.providers.count > 1 {
            Section {
                SwiftUI.Picker("Method", selection: $model.provider) {
                    ForEach(step.providers, id: \.self) { Text(TwoStep.name($0)).tag($0) }
                }
                .wardRow()
            }
        }
        Section {
            if model.provider == 7 {
                submitButton("Use security key", enabled: true) {
                    if let window { model.useSecurityKey(window) }
                }
            } else {
                TextField(TwoStep.name(model.provider), text: $model.code)
                    .keyboardType(model.provider == 3 ? .asciiCapable : .numberPad)
                    .textContentType(.oneTimeCode)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .wardRow()
                submitButton("Continue", enabled: !model.code.isEmpty) { model.submit() }
            }
        }
        Section {
            Button("Back") { model.restart() }.frame(maxWidth: .infinity).wardRow()
        }
    }

    private func submitButton(_ title: String, enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Group {
                if model.busy { ProgressView() } else { Text(title).fontWeight(.semibold) }
            }
            .frame(maxWidth: .infinity, minHeight: 30)
        }
        .buttonStyle(.borderedProminent)
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets())
        .disabled(!enabled || model.busy)
    }
}

private struct WindowReader: UIViewRepresentable {
    let found: (UIWindow?) -> Void
    final class Probe: UIView {
        var found: (UIWindow?) -> Void = { _ in }
        override func didMoveToWindow() {
            super.didMoveToWindow()
            found(window)
        }
    }
    func makeUIView(context: Context) -> Probe {
        let view = Probe()
        view.found = { window in DispatchQueue.main.async { found(window) } }
        view.isUserInteractionEnabled = false
        return view
    }
    func updateUIView(_ view: Probe, context: Context) {}
}
#endif
