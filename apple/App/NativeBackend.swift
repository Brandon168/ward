import UIKit

// The native screens' vault: Session does the work, this translates.
@MainActor final class NativeBackend: WardVaultBackend {
    private let session: Session
    // Things only the host can do: show Send, lock the screen, or ask for another account.
    var onSend: (Object) -> Void = { _ in }
    var onLock: () -> Void = {}
    var onAccountChange: () -> Void = {}
    var onAddAccount: () -> Void = {}
    var onChange: () -> Void = {}

    init(_ session: Session) { self.session = session }

    nonisolated func snapshot() async throws -> VaultSnapshot {
        let listing = try await session.listing()
        let accounts = try await session.accounts()
        var snapshot = VaultSnapshot()
        snapshot.items = listing.rows("items").compactMap(VaultItem.init(object:))
        snapshot.folders = listing.rows("folders").map { WardFolder(id: $0.str("id"), name: $0.str("name")) }
        snapshot.collections = listing.rows("collections").map {
            WardCollection(id: $0.str("id"), name: $0.str("name"), organizationId: $0.str("organizationId"))
        }
        snapshot.pending = listing.rows("pending").map {
            PendingChange(id: $0.str("id"), kind: $0.str("kind"), name: $0.str("name"), problem: $0.str("problem"))
        }
        snapshot.accounts = accounts.all.map { WardAccount(id: $0.accountId, email: $0.email, server: $0.server) }
        snapshot.activeAccount = accounts.active?.accountId
        return snapshot
    }
    nonisolated func sync() async throws { try await session.sync() }
    nonisolated func detail(_ id: String) async throws -> VaultItem {
        do {
            guard let item = VaultItem(object: try await session.detail(id)) else { throw Failure.changed }
            return item
        } catch Failure.authentication {
            // Cancelled or wrong confirmation, or a password this account may not view.
            throw Failure.authentication
        }
    }
    nonisolated func save(_ item: VaultItem) async throws -> String {
        var input = item.payload
        if item.isNew {
            input["id"] = ""
            if item.type == .sshKey, var key = input["sshKey"] as? [String: String], (key["keyFingerprint"] ?? "").isEmpty {
                key["keyFingerprint"] = SSHKey.fingerprint(key["publicKey"] ?? "")
                input["sshKey"] = key
            }
        }
        return try await session.save(input)
    }
    nonisolated func trash(_ id: String) async throws { try await session.change(.delete, id) }
    nonisolated func restore(_ id: String) async throws { try await session.change(.restore, id) }
    nonisolated func deletePermanently(_ id: String) async throws { try await session.purge(id) }
    nonisolated func setArchived(_ id: String, _ archived: Bool) async throws {
        try await session.change(archived ? .archive : .unarchive, id)
    }
    nonisolated func setFavorite(_ id: String, _ favorite: Bool) async throws {
        try await session.change(.favorite, id, favorite: favorite)
    }
    nonisolated func deletePasskey(_ id: String, credential: String) async throws {
        try await session.removePasskey(id, credential: credential)
    }
    nonisolated func createFolder(_ name: String) async throws -> WardFolder {
        WardFolder(id: try await session.saveFolder(nil, name: name), name: name)
    }
    nonisolated func renameFolder(_ id: String, _ name: String) async throws { _ = try await session.saveFolder(id, name: name) }
    nonisolated func deleteFolder(_ id: String) async throws { try await session.deleteFolder(id) }
    nonisolated func totp(_ id: String) async throws -> OneTimeCode {
        let detail = try await session.detail(id)
        guard let code = OneTimeCode(secret: detail.str("totp")) else { throw Failure.invalid }
        return code
    }
    nonisolated func openSend(noteID: String?) async throws {
        let note = try await session.call("openSend", noteID.map { ["id": $0] } ?? [:])
        await MainActor.run { onSend(note) }
    }
    nonisolated func exportVault(csv: Bool) async throws -> (data: Data, omitted: Int) { try await session.export(csv: csv) }
    nonisolated func importVault(_ data: Data, csv: Bool) async throws { try await session.importVault(data, csv: csv) }
    nonisolated func addAttachment(_ id: String, file: URL) async throws { try await session.addAttachment(id, file: file) }
    nonisolated func attachment(_ id: String, _ attachment: String) async throws -> URL {
        try await session.attachment(id, attachment)
    }
    nonisolated func deleteAttachment(_ id: String, _ attachment: String) async throws {
        try await session.deleteAttachment(id, attachment)
    }
    nonisolated func resolve(_ change: String, keepMine: Bool) async throws {
        try await session.resolve(change, keepMine: keepMine)
    }
    nonisolated func health() async throws -> VaultHealth { try await session.health() }
    nonisolated func settings() async -> VaultSettings { await session.settings() }
    nonisolated func update(_ settings: VaultSettings) async throws {
        try await session.update(settings)
        await MainActor.run { onChange() }
    }
    nonisolated func setPIN(_ pin: String?) async throws { try await session.setPIN(pin) }

    nonisolated func lock() async { await MainActor.run { onLock() } }
    nonisolated func switchAccount(_ id: String) async throws {
        guard let id = UUID(uuidString: id) else { throw Failure.invalid }
        try await session.select(id)
        await MainActor.run { onAccountChange() }
    }
    nonisolated func addAccount() async throws { await MainActor.run { onAddAccount() } }
    nonisolated func signOut(_ id: String) async throws {
        guard let id = UUID(uuidString: id) else { throw Failure.invalid }
        let before = try await session.accounts().active?.id
        try await session.signOut(id)
        if before == id { await MainActor.run { onAccountChange() } }
    }
}
