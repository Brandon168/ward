import Foundation
import CryptoKit
import LocalAuthentication
import Security

struct Snapshot: Codable {
    let account: UUID
    let server, email, device, protectedKey: String
    let kdf: KDF
    var passwordAt: Date
    var tokens: String
    var sync: Data
    var version = UUID()
    var rules: MatchRules? = nil

    func unlock(password: String) throws -> VaultKey {
        let master = try kdf.derive(password, email: email)
        return try VaultKey(VaultKey(master: master).decrypt(protectedKey))
    }
    func biometric(_ store: Storage, context: LAContext? = nil) throws -> VaultKey {
        guard (0..<14*86400).contains(Date().timeIntervalSince(passwordAt)) else { throw Failure.authentication }
        return try VaultKey(store.readBiometric(account, context))
    }
}

struct Keychain {
    let group: String
    private func query(_ name: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "Ward.v1",
         kSecAttrAccount as String: name, kSecAttrAccessGroup as String: group]
    }
    func hasBiometric(_ name: String) -> Bool {
        var q = query(name)
        let context = LAContext()
        context.interactionNotAllowed = true
        q[kSecUseAuthenticationContext as String] = context
        let result = SecItemCopyMatching(q as CFDictionary, nil)
        return result == errSecSuccess || result == errSecInteractionNotAllowed
    }
    func load(_ name: String, biometric: Bool = false, context supplied: LAContext? = nil) throws -> Data {
        var q = query(name)
        q[kSecReturnData as String] = true
        if biometric {
            let context = supplied ?? LAContext()
            // A simulator without enrollment can return an ACL-protected
            // item without authenticating. Require a usable authenticator
            // before asking Keychain to enforce the current-set ACL.
            guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics,error:nil) else {
                throw Failure.authentication
            }
            context.localizedReason = "Unlock Ward"
            context.localizedCancelTitle = "Cancel"
            context.localizedFallbackTitle = ""
            q[kSecUseAuthenticationContext as String] = context
        }
        var value: CFTypeRef?
        let result = SecItemCopyMatching(q as CFDictionary, &value)
        if result == errSecItemNotFound { throw Failure.invalid }
        if biometric && result == errSecUserCanceled { throw Failure.cancelled }
        guard result == errSecSuccess, let data = value as? Data else {
            // OSStatus is not secret. Biometric prompts are the user's call.
            wardAuth.error("keychain load OSStatus \(Int(result), privacy: .public), biometric \(biometric, privacy: .public)")
            throw biometric ? Failure.locked : Failure.keychain
        }
        return data
    }
    func add(_ name: String, _ data: Data, biometric: Bool = false) throws {
        var q = query(name)
        q[kSecValueData as String] = data
        if biometric {
            // Replace any stale biometric item (for example after biometryCurrentSet invalidation)
            // without touching deviceKey()'s race-safe non-biometric add.
            _ = SecItemDelete(query(name) as CFDictionary)
            guard let acl = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly,
                                                            .biometryCurrentSet, nil) else {
                wardAuth.error("keychain acl unavailable")
                throw Failure.keychain
            }
            q[kSecAttrAccessControl as String] = acl
        } else {
            q[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        }
        let result = SecItemAdd(q as CFDictionary, nil)
        guard result == errSecSuccess else {
            wardAuth.error("keychain add OSStatus \(Int(result), privacy: .public)")
            throw Failure.keychain
        }
    }
    func deviceKey() throws -> SymmetricKey {
        do { return SymmetricKey(data: try load("cache")) }
        catch Failure.invalid {
            // Another process may create the shared key at the same moment.
            try? add("cache", Data.random(32))
            return SymmetricKey(data: try load("cache"))
        }
    }
}

// The app and both extensions are separate processes. Keep the lock only over the
// compare-and-swap, never over networking, key derivation or a biometric prompt.
struct Storage {
    let folder: URL
    // The App Group folder: the account list and settings. An account's own vault is in `folder`.
    var root: URL
    let key: SymmetricKey
    let readBiometric: (UUID, LAContext?) throws -> Data
    let hasBiometric: (UUID) -> Bool
    let enroll: (UUID, Data) throws -> Void
    var forget: (UUID) throws -> Void = { _ in }

    init(folder: URL, key: SymmetricKey,
         readBiometric: @escaping (UUID, LAContext?) throws -> Data,
         hasBiometric: @escaping (UUID) -> Bool = { _ in true },
         enroll: @escaping (UUID, Data) throws -> Void) {
        self.folder = folder
        root = folder
        self.key = key
        self.readBiometric = readBiometric
        self.hasBiometric = hasBiometric
        self.enroll = enroll
    }
    init(folder: URL, key: SymmetricKey,
         readBiometric: @escaping (UUID) throws -> Data,
         hasBiometric: @escaping (UUID) -> Bool = { _ in true },
         enroll: @escaping (UUID, Data) throws -> Void) {
        self.init(folder: folder, key: key, readBiometric: { id, _ in try readBiometric(id) },
                  hasBiometric: hasBiometric, enroll: enroll)
    }

    // Whether Face ID or Touch ID could answer now. Never prompts.
    static var biometrics: Bool { LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics,error:nil) }
    static var biometryName: String {
        let context = LAContext()
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) else {
            return "Face ID or Touch ID"
        }
        switch context.biometryType {
        case .faceID: return "Face ID"
        case .touchID: return "Touch ID"
        default: return "Face ID or Touch ID"
        }
    }
    static var hasSnapshot: Bool { (try? shared().hasSnapshot) ?? false }
    // The active account's storage: what AutoFill, Safari and the app open.
    static func shared() throws -> Storage {
        let base = try appGroup()
        let accounts = AccountRegistry(base)
        guard let active = try accounts.active() else { return base }
        return accounts.storage(active, from: base)
    }
    // The single-account layout at the App Group root, where the registry also lives.
    static func appGroup() throws -> Storage {
        let info = Bundle.main.infoDictionary ?? [:]
        guard let folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: info.str("WardAppGroup")),
              let group = info["WardKeyGroup"] as? String, !group.isEmpty else {
            wardAuth.error("app group container or key group missing")
            throw Failure.keychain
        }
        let chain = Keychain(group: group)
        var storage = try Storage(folder: folder, key: chain.deviceKey(),
            readBiometric: { try chain.load($0.uuidString, biometric: true, context: $1) },
            hasBiometric: { chain.hasBiometric($0.uuidString) },
            enroll: { try chain.add($0.uuidString, $1, biometric: true) })
        storage.forget = { try chain.remove($0.uuidString) }
        return storage
    }
    private var file: URL { folder.appendingPathComponent("ward.cache") }
    var hasSnapshot: Bool { FileManager.default.fileExists(atPath:file.path) }
    // A public random revision is authenticated as AAD. Cheap freshness
    // checks need only the prefix, never another full vault decode.
    func isCurrent(_ version: UUID) throws -> Bool {
        let handle = try FileHandle(forReadingFrom:file)
        defer { try? handle.close() }
        return try handle.read(upToCount:36) == Data(version.uuidString.utf8)
    }
    func read() throws -> Snapshot? {
        do {
            let data = try Data(contentsOf:file)
            let box = try AES.GCM.SealedBox(combined:Data(data.dropFirst(36)))
            let plain = try AES.GCM.open(box,using:key,authenticating:data.prefix(36))
            return try PropertyListDecoder().decode(Snapshot.self,from:plain)
        } catch CocoaError.fileReadNoSuchFile { return nil }
    }
    func commit(_ snapshot: inout Snapshot, replacing old: UUID?) throws {
        let fd = open(folder.appendingPathComponent("ward.lock").path, O_CREAT | O_RDWR, 0o600)
        guard fd >= 0 else {
            wardAuth.error("app group lock open failed: \(Int(errno), privacy: .public)")
            throw Failure.keychain
        }
        defer { close(fd) }
        guard flock(fd, LOCK_EX) == 0 else {
            wardAuth.error("app group lock failed: \(Int(errno), privacy: .public)")
            throw Failure.keychain
        }
        if let old {
            guard try isCurrent(old) else { throw Failure.changed }
        } else if FileManager.default.fileExists(atPath:file.path) { throw Failure.changed }
        var next = snapshot
        next.version = UUID()
        let prefix = Data(next.version.uuidString.utf8)
        let encoder = PropertyListEncoder()
        encoder.outputFormat = .binary
        let box = try AES.GCM.seal(encoder.encode(next),using:key,authenticating:prefix)
        guard let body = box.combined else { throw Failure.invalid }
        let data = prefix + body
        #if os(iOS)
        try data.write(to: file, options: [.atomic, .completeFileProtection])
        #else
        try data.write(to: file, options: .atomic)
        #endif
        var url = file, values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
        snapshot = next
    }
    func revoke() throws {
        if var state = try read() {
            let old = state.version
            try commit(&state, replacing: old)
        }
    }
}
