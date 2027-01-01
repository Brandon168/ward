import AuthenticationServices
import UIKit

final class Provider: ASCredentialProviderViewController {
    private var work: Task<Void,Never>?
    private var expiry: Task<Void,Never>?
    private var finished = false
    private var configuring = false
    private var shown = false
    private var appearing: CheckedContinuation<Void,Never>?
    private var content: UIView?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Gate.bg
    }
    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        focus()
    }
    // The list's rows hold this controller and the open vault: let go of both.
    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        guard finished else { return }
        content?.removeFromSuperview()
        content = nil
    }
    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        appear()
    }
    private func appear() {
        shown = true
        appearing?.resume()
        appearing = nil
    }
    // Face ID and cancelling wait for the sheet. Nothing else does.
    private func appeared() async {
        if !shown { await withCheckedContinuation { appearing = $0 } }
    }
    private func show(_ next: UIView) {
        content?.removeFromSuperview()
        content = next
        next.frame = view.bounds
        next.autoresizingMask = [.flexibleWidth,.flexibleHeight]
        view.addSubview(next)
        if next.window != nil { focus() }
    }
    private func focus() {
        (content as? Gate)?.focus()
        (content as? Picker)?.focus()
    }
    private func cancel(_ code: ASExtensionError.Code = .userCanceled) {
        guard !finished else { return }
        finished = true
        work?.cancel()
        expiry?.cancel()
        appear()
        // Skipping setup leaves Ward on. Opening the app publishes later.
        if configuring { return extensionContext.completeExtensionConfigurationRequest() }
        extensionContext.cancelRequest(withError:NSError(domain:ASExtensionErrorDomain,code:code.rawValue))
    }
    private func requireUI() { cancel(.userInteractionRequired) }
    override func provideCredentialWithoutUserInteraction(for request: any ASCredentialRequest) { requireUI() }
    override func provideCredentialWithoutUserInteraction(for identity: ASPasswordCredentialIdentity) { requireUI() }
    override func performWithoutUserInteractionIfPossible(passkeyRegistration: ASPasskeyCredentialRequest) { requireUI() }

    private func open(only id: String? = nil, _ body: @escaping (Vault) throws -> Void) {
        expiry = Task { [weak self] in
            do { try await Task.sleep(for:.seconds(60)) } catch { return }
            self?.cancel()
        }
        work = Task {
            do {
                let (state,ask) = try await Task.detached { () throws -> (Snapshot,Bool) in
                    let store = try Storage.shared()
                    guard let state = try store.read()?.ruled(store) else { throw Failure.locked }
                    return (state, Storage.biometrics && store.settings().biometrics)
                }.value
                var key: VaultKey?
                if ask {
                    await self.appeared()
                    guard !self.finished else { return }
                    key = try await Task.detached { () throws -> VaultKey? in
                        let store = try Storage.shared()
                        guard store.settings().biometrics else { return nil }
                        do { return try state.biometric(store) }
                        catch Failure.authentication { return nil } // Password renewal due.
                        catch Failure.invalid { return nil } // No enrolled key.
                    }.value
                }
                guard !self.finished else { return }
                guard let key else { return self.password(state,only:id,body) }
                try await self.opened(state,key,only:id,body)
            } catch {
                await self.appeared()
                self.cancel(.failed)
            }
        }
    }
    // Ask for the password only when no biometric key is available.
    // Cancelling an OS prompt must end the request without another prompt.
    private func password(_ state: Snapshot, only id: String?, _ body: @escaping (Vault) throws -> Void) {
        show(Gate(biometrics:false,note:state.server,cancel:{ [weak self] in self?.cancel() }) { [weak self] password in
            guard let self, !self.finished else { return }
            self.work = Task {
                do {
                    let key: VaultKey
                    do { key = try await Task.detached { try state.unlock(password:password ?? "") }.value }
                    catch {
                        guard !self.finished, let gate = self.content as? Gate else { return }
                        gate.fail("Couldn't unlock. Check your master password.")
                        return gate.focus()
                    }
                    try await self.opened(state,key,only:id,body)
                } catch { self.cancel(.failed) }
            }
        })
    }
    private func opened(_ state: Snapshot, _ key: VaultKey, only id: String?, _ body: (Vault) throws -> Void) async throws {
        let vault = try await Task.detached { try Vault(state,key,only:id) }.value
        try validate(vault)
        // The whole vault is open, so refill whatever iOS forgot while Ward was off.
        if id == nil, !configuring { Publisher.shared.publish(vault) }
        try body(vault)
    }
    // iOS calls this once, right after Ward is turned on in Settings.
    override func prepareInterfaceForExtensionConfiguration() {
        configuring = true
        guard Storage.hasSnapshot else { return cancel() }
        open { [self] vault in
            work = Task {
                _ = await Publisher.shared.publish(vault).value
                cancel()
            }
        }
    }
    private func validate(_ vault: Vault) throws {
        guard !finished, try Storage.shared().isCurrent(vault.state.version) else { throw Failure.changed }
    }
    private func choose(_ title: String, _ choices: [Choice], note: String? = nil) {
        show(Picker(title,choices,note:note,cancel:{ [weak self] in self?.cancel() }) { [weak self] choice in
            do { try choice.run() } catch { self?.cancel(.failed) }
        })
    }
    private func complete(_ item: Item, vault: Vault, code: Bool) throws {
        try validate(vault)
        if code {
            let value = try otp(item.key.text(item.login.required("totp")))
            extensionContext.completeOneTimeCodeRequest(using:ASOneTimeCodeCredential(code:value))
        } else {
            let password = try item.key.text(item.login.required("password"))
            extensionContext.completeRequest(withSelectedCredential:ASPasswordCredential(user:item.summary.str("username"),password:password))
        }
        finished = true
    }
    private func assertKey(_ pk: Passkey, vault: Vault, rp: String, hash: Data) throws {
        try validate(vault)
        let signed = try pk.sign(rp:rp,hash:hash)
        extensionContext.completeAssertionRequest(using:ASPasskeyAssertionCredential(userHandle:pk.handle,relyingParty:rp,
            signature:signed.signature,clientDataHash:hash,authenticatorData:signed.auth,credentialID:pk.id))
        finished = true
    }
    // Passkeys only ever appear for their own relying party. Passwords and codes
    // for other sites are listed after the matches, to be picked by hand.
    private func list(_ ids: [ASCredentialServiceIdentifier], code: Bool = false, params: ASPasskeyCredentialRequestParameters? = nil) {
        var sites = ids.compactMap(\.site)
        // An app's passkey request may name only its relying party, which iOS has checked.
        if sites.isEmpty, let rp = params?.relyingPartyIdentifier, let site = Site.named(rp) { sites = [site] }
        open { [self] vault in
            if let blocked = sites.first(where:{ vault.rules.blocks($0.host) }) {
                return choose(blocked.host,[],note:"Ward is turned off for this site in Settings.")
            }
            if let rp = params?.relyingPartyIdentifier, vault.rules.blocks(rp.lowercased()) {
                return choose(rp,[],note:"Ward is turned off for this site in Settings.")
            }
            var choices: [Choice] = []
            if let p = params {
                for item in vault.active where item.allowed {
                    for pk in (try? item.passkeys()) ?? [] where pk.rp == p.relyingPartyIdentifier &&
                        (p.allowedCredentials.isEmpty || p.allowedCredentials.contains(pk.id)) {
                        choices.append(Choice(name:pk.user,detail:"Passkey") { [self] in
                            try assertKey(pk,vault:vault,rp:p.relyingPartyIdentifier,hash:p.clientDataHash)
                        })
                    }
                }
            }
            let logins = try vault.candidates(sites.map(vault.widen),code:code)
            choices += logins.map { login in
                Choice(name:login.item.summary.str("name"),detail:login.item.summary.str("username"),sites:login.match ? nil : login.sites,search:login.sites) { [self] in
                    try complete(login.item,vault:vault,code:code)
                }
            }
            let kind = code ? "one-time codes" : params == nil ? "logins" : "passkeys or logins"
            let note = choices.isEmpty ? "Ward has no \(kind) to fill." :
                sites.isEmpty && ids.contains { $0.identifier.lowercased().hasPrefix("http:") } ? "This page isn't encrypted, so Ward suggests nothing. Search for a login to fill." :
                sites.isEmpty ? "Ward can't match this request to a site. Search for a login to fill." :
                "No \(kind) match. Search for a login to fill."
            choose(params?.relyingPartyIdentifier ?? sites.first?.host ?? ids.lazy.compactMap(\.name).first ?? "Ward",choices,note:note)
        }
    }
    override func prepareCredentialList(for serviceIdentifiers: [ASCredentialServiceIdentifier]) { list(serviceIdentifiers) }
    override func prepareCredentialList(for serviceIdentifiers: [ASCredentialServiceIdentifier], requestParameters: ASPasskeyCredentialRequestParameters) {
        list(serviceIdentifiers,params:requestParameters)
    }
    override func prepareOneTimeCodeCredentialList(for serviceIdentifiers: [ASCredentialServiceIdentifier]) { list(serviceIdentifiers,code:true) }
    private func provide(_ identity: any ASCredentialIdentity, passkey: ASPasskeyCredentialRequest? = nil) {
        open(only:identity.recordIdentifier) { [self] vault in
            let item = try vault.find(identity.recordIdentifier ?? "")
            // iOS may still hold an identity published before the item was archived elsewhere.
            guard !item.archived else { throw Failure.changed }
            if let request = passkey, let p = identity as? ASPasskeyCredentialIdentity {
                guard !vault.rules.blocks(p.relyingPartyIdentifier.lowercased()) else { throw Failure.changed }
                guard let pk = try item.passkeys().first(where:{ $0.id == p.credentialID && $0.handle == p.userHandle && $0.rp == p.relyingPartyIdentifier })
                    else { throw Failure.changed }
                try assertKey(pk,vault:vault,rp:p.relyingPartyIdentifier,hash:request.clientDataHash)
            } else {
                guard let site = identity.serviceIdentifier.site, item.matches(site),
                      identity is ASPasswordCredentialIdentity || identity is ASOneTimeCodeCredentialIdentity else { throw Failure.invalid }
                try complete(item,vault:vault,code:identity is ASOneTimeCodeCredentialIdentity)
            }
        }
    }
    override func prepareInterfaceToProvideCredential(for request: any ASCredentialRequest) {
        provide(request.credentialIdentity,passkey:request as? ASPasskeyCredentialRequest)
    }
    override func prepareInterfaceToProvideCredential(for identity: ASPasswordCredentialIdentity) { provide(identity) }

    private func save(_ vault: Vault, _ input: Object, fields: [String:String]? = nil, completion: @escaping () -> Void) throws {
        try validate(vault)
        work = Task {
            do {
                var next = vault
                _ = try await next.save(input,server:Server(next.state.server),passkey:fields)
                try validate(vault)
                try Storage.shared().commit(&next.state,replacing:vault.state.version)
                _ = await Publisher.shared.publish(next).value
                finished = true
                completion()
            } catch { cancel(.failed) }
        }
    }
    override func prepareInterface(forPasskeyRegistration registrationRequest: any ASCredentialRequest) {
        guard let request = registrationRequest as? ASPasskeyCredentialRequest,
              let identity = request.credentialIdentity as? ASPasskeyCredentialIdentity,
              request.clientDataHash.count == 32,
              request.supportedAlgorithms.isEmpty || request.supportedAlgorithms.contains(.ES256) else { cancel(.failed); return }
        let rp = identity.relyingPartyIdentifier
        open { [self] vault in
            let site = try Site("https://"+rp)
            guard site.host == rp, !vault.rules.blocks(site.host) else { throw Failure.invalid }
            for item in vault.items {
                if try item.passkeys().contains(where:{ pk in pk.rp == rp && request.excludedCredentials?.contains(where:{ $0.credentialID == pk.id }) == true }) {
                    throw Failure.conflict
                }
            }
            choose("Create a passkey for "+rp+"?",[Choice(name:identity.userName,detail:"New passkey") { [self] in
                let registration = try Passkey.register(rp:rp,user:identity.userName,handle:identity.userHandle)
                try save(vault,["name":rp,"username":identity.userName,"uris":[site.url.absoluteString]],fields:registration.fields) { [self] in
                    extensionContext.completeRegistrationRequest(using:ASPasskeyRegistrationCredential(relyingParty:rp,
                        clientDataHash:request.clientDataHash,credentialID:registration.id,attestationObject:registration.attestation))
                }
            }])
        }
    }
    @available(iOS 26.2, *)
    override func performWithoutUserInteractionIfPossible(savePasswordRequest: ASSavePasswordRequest) { requireUI() }
    @available(iOS 26.2, *)
    override func prepareInterface(for request: ASSavePasswordRequest) {
        guard let site = request.serviceIdentifier.site, !request.credential.password.isEmpty else { cancel(.failed); return }
        open { [self] vault in
            guard !vault.rules.blocks(site.host) else { return cancel(.failed) }
            let pages = try vault.widen(site)
            let user = request.credential.user
            var choices: [Choice] = []
            for item in vault.items where item.matches(pages) && item.summary.str("username") == user && item.raw["edit"] as? Bool != false {
                choices.append(Choice(name:item.summary.str("name"),detail:"Update password") { [self] in
                    try save(vault,["id":item.id,"revision":item.raw.str("revisionDate"),"password":request.credential.password]) { [self] in
                        extensionContext.completeSavePasswordRequest()
                    }
                })
            }
            choices.append(Choice(name:site.host,detail:"Save as a new login") { [self] in
                try save(vault,["name":site.host,"uris":[site.url.absoluteString],"username":user,"password":request.credential.password]) { [self] in
                    extensionContext.completeSavePasswordRequest()
                }
            })
            choose("Save "+user+" for "+site.host+"?",choices)
        }
    }
    @available(iOS 26.2, *)
    override func performWithoutUserInteraction(generatePasswordsRequest request: ASGeneratePasswordsRequest) {
        guard request.serviceIdentifier.site != nil else { cancel(.failed); return }
        // Generation never reads or writes the vault. Saving always requires verification.
        let rules = [request.passwordRulesFromQuirks,request.passwordFieldPasswordRules,request.confirmPasswordFieldPasswordRules].compactMap { $0 }
        var passwords = [ASGeneratedPassword]()
        for (kind,symbols) in [(ASGeneratedPassword.Kind.strong,true),(.alphanumeric,false)] {
            if let value = try? generate(rules,symbols:symbols) {
                passwords.append(ASGeneratedPassword(kind:kind,value:value))
            }
        }
        guard !passwords.isEmpty else { cancel(.failed); return }
        extensionContext.completeGeneratePasswordRequest(results:passwords)
    }
}
