import CryptoKit
import Foundation

// A small record sealed with the shared device key (Storage.key), kept in an
// App Group folder. The lock covers only the read-change-write, across the app
// and both extensions, never key derivation or networking.
struct SealedFile {
    let url: URL
    let key: SymmetricKey
    // Authenticated with the record, so one record can't stand in for another.
    let purpose: String

    private func open_(_ data: Data) throws -> Data {
        try AES.GCM.open(AES.GCM.SealedBox(combined:data), using:key, authenticating:Data(purpose.utf8))
    }
    private func plain() throws -> Data? {
        do { return try open_(Data(contentsOf:url)) }
        catch CocoaError.fileReadNoSuchFile { return nil }
    }
    func read<T: Decodable>(_ type: T.Type) throws -> T? {
        try plain().map { try PropertyListDecoder().decode(T.self, from:$0) }
    }
    // Setting the value to nil removes the file. A missing folder is an error,
    // never recreated: after sign-out nothing may bring an account's data back.
    @discardableResult
    func update<T: Codable, R>(_ type: T.Type, _ body: (inout T?) throws -> R) throws -> R {
        let fd = open(url.path + ".lock", O_CREAT | O_RDWR, 0o600)
        guard fd >= 0 else { throw Failure.keychain }
        defer { close(fd) }
        guard flock(fd, LOCK_EX) == 0 else { throw Failure.keychain }
        let before = try plain()
        var value = try before.map { try PropertyListDecoder().decode(T.self, from:$0) }
        let result = try body(&value)
        guard let value else {
            if before != nil { try FileManager.default.removeItem(at:url) }
            return result
        }
        let encoder = PropertyListEncoder()
        encoder.outputFormat = .binary
        let after = try encoder.encode(value)
        guard after != before else { return result }
        guard let data = try AES.GCM.seal(after, using:key, authenticating:Data(purpose.utf8)).combined else { throw Failure.invalid }
        #if os(iOS)
        try data.write(to:url, options:[.atomic, .completeFileProtection])
        #else
        try data.write(to:url, options:.atomic)
        #endif
        var file = url, values = URLResourceValues()
        values.isExcludedFromBackup = true
        try file.setResourceValues(values)
        return result
    }
    // For wiping: works even when the record can no longer be opened.
    func remove() throws {
        do { try FileManager.default.removeItem(at:url) }
        catch CocoaError.fileNoSuchFile {}
    }
}

// pin.js: PBKDF2 for the in-memory PIN, Argon2id for the one kept on disk.
enum PinKDF: Codable, Equatable {
    case pbkdf2(iterations: Int)
    // memory is in MiB, as in pin.js.
    case argon2id(iterations: Int, memory: Int, parallelism: Int)

    // The same Argon2 C code as the account KDF (KDF.derive), but over the raw
    // PIN and salt as pin.js does it.
    func derive(_ pin: String, _ salt: Data) throws -> Data {
        let secret = Data(pin.utf8)
        switch self {
        case .pbkdf2(let iterations):
            guard iterations > 0, iterations <= Int(UInt32.max) else { throw Failure.invalid }
            return try KDF.pbkdf(secret, salt, UInt32(iterations))
        case .argon2id(let iterations, let memory, let parallelism):
            guard (1...10).contains(iterations), (16...1024).contains(memory), (1...16).contains(parallelism) else { throw Failure.kdfUnsupported }
            var out = Data(count:32)
            let status = secret.withUnsafeBytes { p in salt.withUnsafeBytes { s in out.withUnsafeMutableBytes { result in
                argon2id_hash_raw(UInt32(iterations), UInt32(memory * 1024), UInt32(parallelism), p.baseAddress, p.count,
                                  s.baseAddress, s.count, result.baseAddress, result.count)
            }}}
            // Fails when the memory can't be had (extensions have little).
            guard status == 0 else { throw Failure.invalid }
            return out
        }
    }
}

struct PinRecord: Codable {
    var version = 1
    let kdf: PinKDF
    let salt: Data
    // AES-256-GCM (nonce, ciphertext, tag) of the 64-byte vault key, AAD = account id, as in pin.js.
    let wrapped: Data
    var fails = 0
}

protocol PinBacking {
    // True when the record outlives the process. Only then does the
    // master-password cadence apply (pin.js "local" mode).
    var persists: Bool { get }
    func update<R>(_ body: (inout PinRecord?) throws -> R) throws -> R
    func wipe() throws
}

// pin.js "session" mode: memory only, so the master password is needed after a restart.
final class MemoryPinBacking: PinBacking {
    private let lock = NSLock()
    private var record: PinRecord?
    let persists = false
    func update<R>(_ body: (inout PinRecord?) throws -> R) throws -> R {
        lock.lock()
        defer { lock.unlock() }
        return try body(&record)
    }
    func wipe() throws { try update { $0 = nil } }
}

struct FilePinBacking: PinBacking {
    static let filename = "ward.pin"
    let file: SealedFile
    let persists = true
    init(folder: URL, key: SymmetricKey, accountId: String) {
        file = SealedFile(url:folder.appendingPathComponent(Self.filename), key:key, purpose:"ward.pin.v1:" + accountId)
    }
    func update<R>(_ body: (inout PinRecord?) throws -> R) throws -> R { try file.update(PinRecord.self, body) }
    func wipe() throws { try file.remove() }
}

enum PinError: Error, Equatable {
    case notSet, empty, passwordDue
    case wrong(remaining: Int)
    // Five wrong PINs: the record is gone and only the master password works.
    case wiped
}

// PIN unlock for one account: a key derived from the PIN wraps the vault key;
// the fifth wrong PIN wipes the record. Any non-empty PIN is accepted.
struct PinStore {
    static let iterations = 600_000
    // pin.js LOCAL_ARGON2.
    static let savedKDF = PinKDF.argon2id(iterations:3, memory:64, parallelism:4)
    static let maxFails = 5
    static let passwordEveryDays = 14

    let accountId: String
    let backing: PinBacking
    // PBKDF2 rounds of the in-memory PIN.
    var rounds = PinStore.iterations
    var passwordDays = PinStore.passwordEveryDays

    var isSet: Bool { (try? backing.update { $0 != nil }) ?? false }

    func set(_ pin: String, key: VaultKey) throws {
        guard !pin.isEmpty else { throw PinError.empty }
        let salt = try Data.random(32)
        let kdf = backing.persists ? Self.savedKDF : .pbkdf2(iterations:rounds)
        let box = try AES.GCM.seal(key.bytes, using:SymmetricKey(data:kdf.derive(pin, salt)), authenticating:Data(accountId.utf8))
        guard let wrapped = box.combined else { throw Failure.invalid }
        let record = PinRecord(kdf:kdf, salt:salt, wrapped:wrapped)
        do { try backing.update { $0 = record } }
        catch is CryptoKitError { // left by an earlier sign-in under another id: nothing can open it
            try backing.wipe()
            try backing.update { $0 = record }
        }
    }

    // passwordAt is Snapshot.passwordAt: when the master password was last
    // typed. A PIN unlock never moves it.
    func passwordDue(_ passwordAt: Date, now: Date = Date()) -> Bool {
        let age = now.timeIntervalSince(passwordAt)
        return age < 0 || age > Double(passwordDays) * 86400
    }

    func unlock(_ pin: String, passwordAt: Date, now: Date = Date()) throws -> VaultKey {
        if backing.persists && passwordDue(passwordAt, now:now) { throw PinError.passwordDue }
        guard !pin.isEmpty else { throw PinError.empty }
        // Count the try before testing it: killing the app mid-check, or two
        // processes guessing at once, never buys a sixth guess.
        let record: PinRecord? = try backing.update { record in
            guard var current = record else { throw PinError.notSet }
            guard current.fails < Self.maxFails else { record = nil; return nil }
            current.fails += 1
            record = current
            return current
        }
        guard let record else { throw PinError.wiped }
        let secret = SymmetricKey(data:try record.kdf.derive(pin, record.salt))
        let plain = try? AES.GCM.open(AES.GCM.SealedBox(combined:record.wrapped), using:secret, authenticating:Data(accountId.utf8))
        guard let plain else {
            let remaining: Int = try backing.update { current in
                guard let latest = current, latest.salt == record.salt else { return 0 }
                if latest.fails >= Self.maxFails { current = nil; return 0 }
                return Self.maxFails - latest.fails
            }
            if remaining == 0 { throw PinError.wiped }
            throw PinError.wrong(remaining:remaining)
        }
        // Removed or replaced while we were deriving: that wins.
        try backing.update { current in
            guard current?.salt == record.salt else { throw PinError.notSet }
            current?.fails = 0
        }
        return try VaultKey(plain)
    }

    func resetFails() throws { try backing.update { $0?.fails = 0 } }
    func clear() throws { try backing.wipe() }
}

// Lock behaviour, per account, in the App Group defaults so every process agrees.
struct LockPreferences {
    // Minutes; 0 means never (coord.js AUTO_LOCK_CHOICES).
    static let timeoutChoices = [5, 15, 30, 60, 240, 0]
    static let defaultTimeout = 30

    let defaults: UserDefaults
    var prefix = "ward."

    var timeoutMinutes: Int {
        get {
            let value = defaults.object(forKey:prefix + "lockTimeout") as? Int
            return value.flatMap { Self.timeoutChoices.contains($0) ? $0 : nil } ?? Self.defaultTimeout
        }
        nonmutating set { defaults.set(newValue, forKey:prefix + "lockTimeout") }
    }
    var lockOnBackground: Bool {
        get { defaults.object(forKey:prefix + "lockOnBackground") as? Bool ?? true }
        nonmutating set { defaults.set(newValue, forKey:prefix + "lockOnBackground") }
    }
    var passwordEveryDays: Int {
        get {
            let value = defaults.object(forKey:prefix + "passwordEveryDays") as? Int ?? 0
            return value > 0 ? value : PinStore.passwordEveryDays
        }
        nonmutating set { defaults.set(newValue, forKey:prefix + "passwordEveryDays") }
    }
    // Whether a vault idle since `lastActive` should now be locked.
    func expired(since lastActive: Date, now: Date = Date()) -> Bool {
        timeoutMinutes > 0 && now.timeIntervalSince(lastActive) >= Double(timeoutMinutes) * 60
    }
}
