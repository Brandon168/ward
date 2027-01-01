import Foundation
@preconcurrency import LocalAuthentication

enum BiometricAvailability: Equatable {
    case signedOut
    case ready
    case unavailable
    case renewalDue
    case notEnrolled
}

// Pure lifecycle policy for automatic biometric prompts so launch, foreground,
// Face ID inactive/active callbacks, explicit locks, and typing are testable
// without UIKit.
struct UnlockPolicy {
    private(set) var mayAutoPrompt: Bool
    private(set) var prompting = false
    private(set) var promptGeneration: UInt64 = 0
    private(set) var explicitlyLocked = false
    private(set) var enteredBackground = false

    init(mayAutoPrompt: Bool = true) {
        self.mayAutoPrompt = mayAutoPrompt
    }

    mutating func beginAutoPrompt(isActive: Bool, hasSnapshot: Bool, vaultOpened: Bool,
                                  hasPendingLogin: Bool, biometricsReady: Bool,
                                  isTyping: Bool) -> UInt64? {
        guard isActive, !vaultOpened, hasSnapshot, !hasPendingLogin, !prompting,
              !explicitlyLocked, mayAutoPrompt else { return nil }
        if isTyping {
            mayAutoPrompt = false
            return nil
        }
        guard biometricsReady else {
            mayAutoPrompt = false
            return nil
        }
        mayAutoPrompt = false
        prompting = true
        promptGeneration &+= 1
        return promptGeneration
    }

    mutating func beginManualPrompt() -> UInt64? {
        guard !prompting else { return nil }
        mayAutoPrompt = false
        prompting = true
        promptGeneration &+= 1
        return promptGeneration
    }

    mutating func finishPrompt(generation: UInt64) {
        guard generation == promptGeneration else { return }
        prompting = false
    }

    func isCurrent(generation: UInt64) -> Bool {
        generation == promptGeneration
    }

    mutating func didInteractWithPassword() {
        mayAutoPrompt = false
    }

    mutating func didLock(explicit: Bool) {
        promptGeneration &+= 1
        prompting = false
        mayAutoPrompt = false
        explicitlyLocked = explicit
    }

    mutating func didEnterBackground() {
        enteredBackground = true
        mayAutoPrompt = false
        promptGeneration &+= 1
        prompting = false
    }

    mutating func willEnterForeground() {
        guard enteredBackground else { return }
        enteredBackground = false
        guard !explicitlyLocked else { return }
        mayAutoPrompt = true
    }
}

actor Session {
    private let storage: () throws -> Storage
    private let transport: Server.Transport?
    private let publish: (Vault) -> Void
    private let prompt: @MainActor (String) async throws -> String
    private let copy: @MainActor (String) -> Void
    private let unpublish: () -> Void

    init(storage: @escaping () throws -> Storage, transport: Server.Transport? = nil,
         publish: @escaping (Vault) -> Void, prompt: @escaping @MainActor (String) async throws -> String,
         copy: @escaping @MainActor (String) -> Void, unpublish: @escaping () -> Void = {}) {
        self.unpublish = unpublish
        self.storage = storage
        self.transport = transport
        self.publish = publish
        self.prompt = prompt
        self.copy = copy
    }

    private var vault: Vault?
    private var pending: Login?
    private var busy = false
    private var biometricWaiting = false
    private var generation = 0
    private var vaultEpoch = 0
    private var deadline = ContinuousClock.now
    private var lifetime = Duration.seconds(120)
    // Set while signing in to one more account, beside the ones already here.
    private var adding = false
    private var target: (storage: Storage, profile: AccountProfile?)?

    // The app's own screens use the typed methods in SessionNative.swift.
    func beginAdding(_ on: Bool) {
        adding = on
        pending = nil
        target = nil
    }
    // Any use of the open vault restarts the lock timer. It never reopens an expired one.
    func touch() {
        guard vault != nil, ContinuousClock.now < deadline else { return }
        deadline = ContinuousClock.now.advanced(by:lifetime)
    }
    func remaining() -> Duration {
        vault == nil ? .zero : max(.zero, ContinuousClock.now.duration(to:deadline))
    }
    private func started(_ settings: VaultSettings) {
        lifetime = .seconds(settings.lockTimeout.rawValue)
        deadline = ContinuousClock.now.advanced(by:lifetime)
    }

    func hasPendingLogin() -> Bool {
        guard let login = pending else { return false }
        if ContinuousClock.now < login.deadline { return true }
        pending = nil
        return false
    }
    func biometricAvailability(hardwareAvailable: Bool) -> BiometricAvailability {
        guard let store = try? storage() else { return .unavailable }
        guard store.hasSnapshot else { return .signedOut }
        guard store.settings().biometrics else { return .notEnrolled }
        guard let state = try? store.read() else { return .unavailable }
        guard hardwareAvailable else { return .unavailable }
        guard (0..<14*86400).contains(Date().timeIntervalSince(state.passwordAt)) else { return .renewalDue }
        guard store.hasBiometric(state.account) else { return .notEnrolled }
        return .ready
    }
    func unlockBiometric(context: LAContext? = nil) async throws -> Int {
        _ = try await call("unlock", [:], context: context)
        return vaultEpoch
    }
    func unlockPassword(_ password: String) async throws -> Int {
        _ = try await call("unlock", ["password": password])
        return vaultEpoch
    }
    func lock(ifVaultEpoch expected: Int) {
        guard vault != nil, vaultEpoch == expected else { return }
        lock()
    }
    // Only an open, unexpired and current vault. Never unlocks or extends one.
    func republish() {
        guard let vault, ContinuousClock.now < deadline, let store = try? storage(),
              (try? store.isCurrent(vault.state.version)) == true else { return }
        publish(vault)
    }
    func lock() {
        generation += 1
        pending = nil
        target = nil
        try? storage().revoke()
        vault = nil
    }
    func perform(_ action: SendAction) async throws -> [WardSend] {
        guard !busy, var current = vault, ContinuousClock.now < deadline else { throw Failure.locked }
        busy = true
        defer { busy = false }
        let epoch = generation, store = try storage(), version = current.state.version
        guard try store.isCurrent(version) else { throw Failure.locked }
        let server = try Server(current.state.server,transport:transport)
        var tokens = try current.key.decrypt(current.state.tokens)
        let before = tokens, expires = deadline
        let result: Result<[WardSend],Error>
        do { result = .success(try await server.sends(action,owner:current.key,tokens:&tokens) {
            guard ContinuousClock.now < expires, try store.isCurrent(version) else { throw Failure.locked }
        }) }
        catch { result = .failure(error) }
        guard epoch == generation, ContinuousClock.now < deadline, try store.isCurrent(version) else { throw Failure.locked }
        if tokens != before {
            current.state.tokens = try current.key.encrypt(tokens)
            try store.commit(&current.state,replacing:version)
            vault = current
        }
        return try result.get()
    }

    func call(_ action: String, _ payload: Object) async throws -> Object {
        try await call(action, payload, context: nil)
    }
    private func call(_ action: String, _ payload: Object, context: LAContext?) async throws -> Object {
        if action == "lock" { lock(); return [:] }
        if action == "list", biometricWaiting {
            let store = try? storage()
            return ["locked":true,"signedOut":!(store?.hasSnapshot ?? true),"items":[]]
        }
        guard !busy else { throw Failure.changed }
        busy = true
        defer { busy = false }
        let epoch = generation
        func check() throws {
            try Task.checkCancellation()
            guard generation == epoch else { throw Failure.locked }
        }
        var store = try storage()
        if ContinuousClock.now >= deadline { vault = nil }
        if action == "list", vault == nil {
            if let login = pending {
                if ContinuousClock.now < login.deadline {
                    return ["locked":true,"signedOut":!store.hasSnapshot,"items":[],"challenge":login.challenge,"providers":login.providers]
                }
                pending = nil
            }
            return ["locked":true,"signedOut":!store.hasSnapshot,"items":[]]
        }
        if action == "login" || action == "twoStep" {
            if action == "login" {
                target = nil
                if adding {
                    let accounts = AccountRegistry(root:store.root,key:store.key)
                    let profile = try accounts.reserve(server:payload.required("server"),email:payload.required("email"))
                    target = (accounts.storage(profile,from:store),profile)
                }
            }
            if let target { store = target.storage }
            let old = try store.read()
            if action == "login" {
                pending = nil
                let next = try await Login(server:Server(payload.required("server"),transport:transport),email:payload.required("email"),
                                           password:payload.required("password"),previous:old)
                try check()
                pending = next
            }
            guard let login = pending else { throw Failure.authentication }
            // Retain a challenge only while the server is actually awaiting a code.
            pending = nil
            let pair: (Snapshot, VaultKey)?
            do {
                pair = try await login.finish(action == "twoStep" ? payload : nil)
            } catch let error as Failure where action == "twoStep" && generation == epoch && !Task.isCancelled && ContinuousClock.now < login.deadline {
                switch error {
                case .twoStepCode, .network: pending = login
                default: break
                }
                throw error
            }
            try check()
            guard let (state,key) = pair else {
                pending = login
                return ["challenge":login.challenge,"providers":login.providers,"webauthn":login.webauthn,"server":login.server.origin]
            }
            let settings = store.settings()
            var signed = state
            signed.rules = settings.rules
            var next = try Vault(signed,key)
            try store.commit(&next.state,replacing:old?.version)
            // The vault key was changed elsewhere: a PIN and queued edits made with the old one can't work any more.
            if let old, (try? key.decrypt(old.tokens)) == nil {
                try? pins(store,state).clear()
                try? queue(store,next).wipe()
            } else { try? pins(store,state).resetFails() }
            if settings.biometrics { try? store.enroll(state.account,key.bytes) }
            if let profile = target?.profile {
                try AccountRegistry(root:store.root,key:store.key).register(profile)
                target = nil
                adding = false
            }
            publish(next)
            vault = next
            vaultEpoch = epoch
            started(settings)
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
                try? pins(store,state).resetFails()
                if store.settings().biometrics { try? store.enroll(state.account,key.bytes) }
            } else {
                guard (0..<14*86400).contains(Date().timeIntervalSince(state.passwordAt)) else { throw Failure.authentication }
                guard store.hasBiometric(state.account) else { throw Failure.invalid }
                biometricWaiting = true
                defer { biometricWaiting = false }
                key = try await withCheckedThrowingContinuation { continuation in
                    DispatchQueue.global(qos: .userInitiated).async {
                        do { continuation.resume(returning: try state.biometric(store, context: context)) }
                        catch { continuation.resume(throwing: error) }
                    }
                }
            }
            try check()
            try opened(state,key,store:store,epoch:epoch)
            return [:]
        }
        guard var current = vault else { throw Failure.locked }
        let old = current.state.version
        if try !store.isCurrent(old) { vault = nil; throw Failure.locked }
        switch action {
        case "openSend":
            if payload.str("id").isEmpty { return [:] }
            let item = try current.find(payload.required("id"))
            guard item.type == 2 else { throw Failure.invalid }
            let detail = try item.detail()
            return ["name":detail.str("name"),"text":try detail.required("notes")]
        // archive: this host can archive; a newer shared page on an older app hides what it can't do.
        case "list": return ["locked":false,"archive":true,"items":current.items.map(\.summary)]
        case "detail":
            let item = try current.find(payload.required("id"))
            if item.needsPassword {
                let password = try await prompt(item.summary.str("name"))
                try check()
                try current.verify(item.id,password:password)
                guard ContinuousClock.now < deadline, try store.isCurrent(old) else { throw Failure.locked }
                vault = current
                return try current.find(item.id).detail()
            }
            return try item.detail()
        case "totp":
            let item = try current.find(payload.required("id"))
            let detail: Object
            if item.needsPassword {
                let password = try await prompt(item.summary.str("name"))
                try check()
                try current.verify(item.id,password:password)
                guard ContinuousClock.now < deadline, try store.isCurrent(old) else { throw Failure.locked }
                vault = current
                detail = try current.find(item.id).detail()
            } else {
                detail = try item.detail()
            }
            let details = try otpDetails(try detail.required("totp"))
            return ["code":details.code,"left":details.left,"period":details.period]
        case "copy":
            let field = payload.str("field")
            guard ["password","notes","username","totp"].contains(field) else { throw Failure.invalid }
            let value = try current.find(payload.required("id")).detail().required(field)
            let text = try field == "totp" ? otp(value) : value
            try check()
            let copy = self.copy
            await MainActor.run {
                if !Task.isCancelled {
                    copy(text)
                }
            }
            return [:]
        case "sync","save":
            let server = try Server(current.state.server,transport:transport)
            let waiting = queue(store,current)
            var result = Object()
            if action == "sync" { _ = try await current.synchronize(server,queue:waiting) }
            else { result["id"] = try await current.save(payload.obj("item"),server:server,queue:waiting) }
            try check()
            try store.commit(&current.state,replacing:old)
            publish(current)
            vault = current
            return result
        case "archive","unarchive":
            let item = try current.find(payload.required("id"))
            if item.needsPassword {
                let password = try await prompt(item.summary.str("name"))
                try check()
                try current.verify(item.id,password:password)
                guard ContinuousClock.now < deadline, try store.isCurrent(old) else { throw Failure.locked }
                vault = current
            }
            let server = try Server(current.state.server,transport:transport)
            try await current.change(action == "archive" ? .archive : .unarchive,item.id,server:server,queue:queue(store,current))
            try check()
            try store.commit(&current.state,replacing:old)
            publish(current)
            vault = current
            return ["id":item.id]
        case "delete":
            let item = try current.find(payload.required("id"))
            guard item.raw["edit"] as? Bool != false else { throw Failure.unsupported }
            if item.needsPassword {
                let password = try await prompt(item.summary.str("name"))
                try check()
                try current.verify(item.id,password:password)
                guard ContinuousClock.now < deadline, try store.isCurrent(old) else { throw Failure.locked }
                vault = current
            }
            let server = try Server(current.state.server,transport:transport)
            try await current.change(.delete,item.id,server:server,queue:queue(store,current))
            try check()
            try store.commit(&current.state,replacing:old)
            publish(current)
            vault = current
            return ["deleted":item.id]
        default: throw Failure.unsupported
        }
    }

    // MARK: Shared with SessionNative.swift

    func queue(_ store: Storage, _ vault: Vault) -> OfflineQueue {
        OfflineQueue(folder:store.folder,key:store.key,accountId:vault.state.account.uuidString)
    }
    // Open a vault that was just unlocked, carrying the current matching settings.
    private func opened(_ state: Snapshot, _ key: VaultKey, store: Storage, epoch: Int) throws {
        guard try store.isCurrent(state.version) else { throw Failure.changed }
        var state = state
        let settings = store.settings()
        if state.rules ?? MatchRules() != settings.rules {
            state.rules = settings.rules
            try store.commit(&state,replacing:state.version)
        }
        vault = try Vault(state,key)
        vaultEpoch = epoch
        started(settings)
        if let vault { publish(vault) }
    }
    func unlockPIN(_ pin: String) async throws -> Int {
        guard !busy else { throw Failure.changed }
        busy = true
        defer { busy = false }
        let epoch = generation, store = try storage()
        guard let state = try store.read() else { throw Failure.locked }
        let key = try pins(store,state).unlock(pin,passwordAt:state.passwordAt)
        guard epoch == generation else { throw Failure.locked }
        try opened(state,key,store:store,epoch:epoch)
        return vaultEpoch
    }
    private func pins(_ store: Storage, _ state: Snapshot) -> PinStore {
        let id = state.account.uuidString
        return PinStore(accountId:id,backing:FilePinBacking(folder:store.folder,key:store.key,accountId:id))
    }
    // Whether the locked screen may ask for the PIN.
    func pinReady() -> Bool {
        guard let store = try? storage(), let state = try? store.read() else { return false }
        let pins = pins(store,state)
        return pins.isSet && !pins.passwordDue(state.passwordAt)
    }
    func settings() -> VaultSettings {
        guard let store = try? storage() else { return VaultSettings() }
        var settings = store.settings()
        if let state = try? store.read() { settings.pinEnabled = pins(store,state).isSet }
        return settings
    }
    func setPIN(_ pin: String?) async throws {
        let (vault,store) = try current()
        if let pin { try pins(store,vault.state).set(pin,key:vault.key) }
        else { try pins(store,vault.state).clear() }
        touch()
    }
    func update(_ settings: VaultSettings) async throws {
        let (open,store) = try current()
        try store.save(settings)
        lifetime = .seconds(settings.lockTimeout.rawValue)
        touch()
        if !settings.biometrics { try store.forget(open.state.account) }
        else if !store.hasBiometric(open.state.account) { try? store.enroll(open.state.account,open.key.bytes) }
        if open.rules != settings.rules {
            try await write { vault,_,_ in
                vault.state.rules = settings.rules
                vault = try Vault(vault.state,vault.key)
            }
        }
    }
    // The open, unexpired, current vault.
    func current() throws -> (Vault, Storage) {
        guard let vault, ContinuousClock.now < deadline else { throw Failure.locked }
        let store = try storage()
        guard try store.isCurrent(vault.state.version) else { throw Failure.locked }
        return (vault,store)
    }
    // Master password again, for one item, when it asks for that.
    func grant(_ id: String) async throws {
        let (open,store) = try current()
        let item = try open.any(id)
        guard item.needsPassword else { return }
        let epoch = generation
        let password = try await prompt(item.summary.str("name"))
        guard epoch == generation, var vault, vault.state.version == open.state.version,
              ContinuousClock.now < deadline, try store.isCurrent(open.state.version) else { throw Failure.locked }
        try vault.verify(id,password:password)
        self.vault = vault
    }
    // Ask for the master password before something that exposes everything.
    func confirmMaster(_ reason: String) async throws {
        let (open,store) = try current()
        let epoch = generation
        let password = try await prompt(reason)
        _ = try open.state.unlock(password:password)
        guard epoch == generation, ContinuousClock.now < deadline, try store.isCurrent(open.state.version) else { throw Failure.locked }
    }
    // For long work inside `write`: throws once the vault is locked, signed out or replaced.
    func unlockedCheck() throws -> () throws -> Void {
        let (vault,store) = try current()
        let version = vault.state.version
        return { guard try store.isCurrent(version) else { throw Failure.locked } }
    }
    // One change at a time, committed only if the vault is still the one it started from.
    // `touching`: the user did this. Syncs and token refreshes the server or a timer starts never hold off the lock.
    @discardableResult
    func write<R>(touching: Bool = true, _ body: (inout Vault, Server, OfflineQueue) async throws -> R) async throws -> R {
        let epoch = generation
        while busy {
            try await Task.sleep(for:.milliseconds(30))
            guard epoch == generation else { throw Failure.locked }
        }
        busy = true
        defer { busy = false }
        var (working,store) = try current()
        let old = working.state.version
        let server = try Server(working.state.server,transport:transport)
        let result = try await body(&working,server,queue(store,working))
        try Task.checkCancellation()
        guard generation == epoch else { throw Failure.locked }
        try store.commit(&working.state,replacing:old)
        publish(working)
        vault = working
        if touching { touch() }
        return result
    }

    // MARK: Accounts

    func accounts() throws -> (all: [AccountProfile], active: AccountProfile?) {
        let store = try storage()
        let registry = AccountRegistry(root:store.root,key:store.key)
        // The vault the single-account app already had becomes the first account.
        if try registry.accounts().isEmpty, let state = try store.read() { try registry.adopt(state) }
        return (try registry.accounts(), try registry.active())
    }
    // Locks the open vault and makes another one the active one. Its own unlock comes next.
    func select(_ id: UUID) throws {
        _ = try accounts()
        let store = try storage()
        lock()
        unpublish()
        try AccountRegistry(root:store.root,key:store.key).select(id)
    }
    // This device forgets the account. Nothing changes on the server.
    func signOut(_ id: UUID) throws {
        let (_,active) = try accounts()
        let store = try storage()
        if active?.id == id { lock() }
        try AccountRegistry(root:store.root,key:store.key).signOut(id,from:store,forgetBiometric:store.forget)
        unpublish()
        if let vault { publish(vault) }
    }
}
