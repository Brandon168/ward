import CryptoKit
import Foundation
import Security

struct AccountProfile: Codable, Equatable, Identifiable {
    let id: UUID
    let server, email: String
    var label: String
    // "" is the App Group root, where the single-account app already keeps
    // ward.cache. Every other account has its own folder.
    let directory: String
    var accountId: String { id.uuidString }
    // Prefix for this account's UserDefaults keys.
    var namespace: String { "ward.account." + accountId + "." }
}

// The accounts on this device, in display order, and which one is active.
// Each account's vault, PIN and offline queue live in its own folder, so an
// ordinary Storage pointed there works unchanged.
struct AccountRegistry {
    struct State: Codable {
        var accounts = [AccountProfile]()
        var active: UUID?
    }
    static let filename = "ward.accounts"
    let root: URL
    let key: SymmetricKey
    private var file: SealedFile {
        SealedFile(url:root.appendingPathComponent(Self.filename), key:key, purpose:"ward.accounts.v1")
    }

    init(root: URL, key: SymmetricKey) {
        self.root = root
        self.key = key
    }
    init(_ base: Storage) { self.init(root:base.folder, key:base.key) }

    func state() throws -> State { try file.read(State.self) ?? State() }
    func accounts() throws -> [AccountProfile] { try state().accounts }
    func active() throws -> AccountProfile? {
        let state = try state()
        return state.accounts.first { $0.id == state.active }
    }
    private func change<R>(_ body: (inout State) throws -> R) throws -> R {
        try file.update(State.self) { stored in
            var state = stored ?? State()
            let result = try body(&state)
            stored = state
            return result
        }
    }

    func folder(_ profile: AccountProfile) -> URL {
        profile.directory.isEmpty ? root : root.appendingPathComponent(profile.directory, isDirectory:true)
    }
    func storage(_ profile: AccountProfile, from base: Storage) -> Storage {
        var storage = Storage(folder:folder(profile), key:base.key, readBiometric:base.readBiometric,
                              hasBiometric:base.hasBiometric, enroll:base.enroll)
        storage.root = root
        storage.forget = base.forget
        return storage
    }
    // Where a sign-in that isn't registered yet keeps its vault: the account's own folder if it has one,
    // else a new one. `register` lists it only after the sign-in worked.
    func reserve(server: String, email: String) throws -> AccountProfile {
        let (origin, email) = try Self.normalize(server:server, email:email)
        if let found = try accounts().first(where:{ $0.server == origin && $0.email == email }) { return found }
        let id = UUID()
        let profile = AccountProfile(id:id, server:origin, email:email, label:email, directory:"account-" + id.uuidString)
        try FileManager.default.createDirectory(at:folder(profile), withIntermediateDirectories:true)
        return profile
    }
    func register(_ profile: AccountProfile) throws {
        try change { state in
            if !state.accounts.contains(where:{ $0.id == profile.id }) { state.accounts.append(profile) }
            state.active = profile.id
        }
    }

    private static func normalize(server: String, email: String) throws -> (String, String) {
        let email = email.trimmingCharacters(in:.whitespacesAndNewlines).lowercased()
        guard !email.isEmpty else { throw Failure.invalid }
        return (try Server(server).origin, email)
    }

    // The same server and email is the same account: it keeps its folder.
    @discardableResult
    func add(server: String, email: String, label: String = "") throws -> AccountProfile {
        try insert(server:server, email:email, label:label, legacy:false)
    }
    // Register the vault the single-account app already has at the root, where it is.
    @discardableResult
    func adopt(_ snapshot: Snapshot, label: String = "") throws -> AccountProfile {
        try insert(server:snapshot.server, email:snapshot.email, label:label, legacy:true)
    }
    private func insert(server: String, email: String, label: String, legacy: Bool) throws -> AccountProfile {
        let (origin, email) = try Self.normalize(server:server, email:email)
        return try change { state in
            if let found = state.accounts.first(where:{ $0.server == origin && $0.email == email }) { return found }
            let id = UUID()
            let atRoot = legacy && !state.accounts.contains { $0.directory.isEmpty }
            let profile = AccountProfile(id:id, server:origin, email:email, label:label.isEmpty ? email : label,
                                         directory:atRoot ? "" : "account-" + id.uuidString)
            try FileManager.default.createDirectory(at:folder(profile), withIntermediateDirectories:true)
            state.accounts.append(profile)
            if state.active == nil { state.active = id }
            return profile
        }
    }

    private func index(_ id: UUID, _ state: State) throws -> Int {
        guard let i = state.accounts.firstIndex(where:{ $0.id == id }) else { throw Failure.changed }
        return i
    }
    func select(_ id: UUID) throws {
        try change { state in
            _ = try index(id, state)
            state.active = id
        }
    }
    func rename(_ id: UUID, to label: String) throws {
        try change { state in
            let i = try index(id, state)
            state.accounts[i].label = label.isEmpty ? state.accounts[i].email : label
        }
    }
    func move(_ id: UUID, to position: Int) throws {
        try change { state in
            let profile = state.accounts.remove(at:try index(id, state))
            state.accounts.insert(profile, at:min(max(position, 0), state.accounts.count))
        }
    }

    // Removes one account's vault, PIN, queue, preferences and (through
    // `forgetBiometric`, given Snapshot.account) its Keychain item. Others stay.
    // The registry entry goes last, so an interrupted sign-out can be repeated.
    func signOut(_ id: UUID, from base: Storage, defaults: UserDefaults? = nil,
                 forgetBiometric: (UUID) throws -> Void) throws {
        let state = try state()
        let profile = state.accounts[try index(id, state)]
        // An unreadable snapshot must not stop the wipe.
        if let snapshot = try? storage(profile, from:base).read() { try forgetBiometric(snapshot.account) }
        let folder = folder(profile)
        func remove(_ url: URL) throws {
            do { try FileManager.default.removeItem(at:url) }
            catch CocoaError.fileNoSuchFile {}
        }
        if profile.directory.isEmpty {
            // Lock files stay: another process may be holding one.
            for name in ["ward.cache", FilePinBacking.filename, OfflineQueue.filename] {
                try remove(folder.appendingPathComponent(name))
            }
        } else { try remove(folder) }
        if let defaults {
            for name in defaults.dictionaryRepresentation().keys where name.hasPrefix(profile.namespace) {
                defaults.removeObject(forKey:name)
            }
        }
        try change { state in
            let i = try index(id, state)
            state.accounts.remove(at:i)
            if state.active == id {
                state.active = state.accounts.isEmpty ? nil : state.accounts[min(i, state.accounts.count - 1)].id
            }
        }
    }
}

extension Keychain {
    // The item Storage.enroll added for this Snapshot.account (service as in Storage.swift).
    func remove(_ name: String) throws {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "Ward.v1",
                                    kSecAttrAccount as String: name, kSecAttrAccessGroup as String: group]
        let result = SecItemDelete(query as CFDictionary)
        guard result == errSecSuccess || result == errSecItemNotFound else {
            wardAuth.error("keychain delete OSStatus \(Int(result), privacy: .public)")
            throw Failure.keychain
        }
    }
}
