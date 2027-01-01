import Foundation

struct Folder: Equatable { let id, name: String }
struct VaultCollection: Equatable { let id, name, organizationId: String }

// Writes to an open vault. The server only refuses a stale *edit*, so trash, restore, delete,
// archive and favorite read the item first and stop if someone else changed it.
extension Vault {
    private func timestamp() -> String { ISO8601DateFormatter().string(from:Date()) }

    private mutating func request(_ server: Server, _ path: String, method: String = "GET", body: Object? = nil) async throws -> Object {
        var tokens = try key.decrypt(state.tokens)
        let result = try await server.request(path, tokens:&tokens, method:method, body:body)
        state.tokens = try key.encrypt(tokens)
        return result
    }
    // Change the saved sync answer, then open it again.
    private mutating func rewrite(_ body: (inout Object) throws -> Void) throws {
        var sync = try state.sync.object()
        try body(&sync)
        state.sync = try sync.json()
        self = try Vault(state,key)
    }
    private mutating func put(_ cipher: Object) throws {
        let id = try cipher.required("id")
        try rewrite { sync in
            var rows = sync.rows("ciphers")
            if let i = rows.firstIndex(where:{ $0.str("id") == id }) {
                // Some answers leave out what only /sync says about this account.
                var next = cipher
                for name in ["collectionIds","edit","viewPassword","organizationId"] where next[name] == nil { next[name] = rows[i][name] }
                rows[i] = next
            } else { rows.append(cipher) }
            sync["ciphers"] = rows
        }
    }

    // MARK: Folders and collections

    func folders() throws -> [Folder] {
        try state.sync.object().rows("folders").compactMap { row in
            guard let name = try? key.text(row.str("name")), !row.str("id").isEmpty else { return nil }
            return Folder(id:row.str("id"),name:name)
        }
    }
    func collections() throws -> [VaultCollection] {
        let sync = try state.sync.object()
        let orgs = try key.organizations(sync.obj("profile"))
        return sync.rows("collections").compactMap { row in
            guard let org = orgs[row.str("organizationId")], let name = try? org.text(row.str("name")) else { return nil }
            return VaultCollection(id:row.str("id"),name:name,organizationId:row.str("organizationId"))
        }
    }
    private func safe(_ id: String) throws -> String {
        guard UUID(uuidString:id) != nil else { throw Failure.invalid }
        return id
    }
    // id nil: create. Returns the folder's id.
    mutating func saveFolder(_ id: String?, name: String, server: Server) async throws -> String {
        let path = try id.map { "/folders/" + (try safe($0)) } ?? "/folders"
        let result = try await request(server, path, method:id == nil ? "POST" : "PUT", body:["name":try key.encrypt(Data(name.utf8))])
        let saved = try result.required("id")
        try rewrite { sync in
            sync["folders"] = sync.rows("folders").filter { $0.str("id") != saved } + [result]
        }
        return saved
    }
    // Its items stay, with no folder.
    mutating func deleteFolder(_ id: String, server: Server) async throws {
        _ = try await request(server, "/folders/" + safe(id), method:"DELETE")
        try rewrite { sync in
            sync["folders"] = sync.rows("folders").filter { $0.str("id") != id }
            sync["ciphers"] = sync.rows("ciphers").map { row in
                var row = row
                if row.str("folderId") == id { row["folderId"] = NSNull() }
                return row
            }
        }
    }
    mutating func setCollections(_ id: String, _ collections: [String], server: Server) async throws {
        let item = try find(id)
        guard item.allowed, !item.raw.str("organizationId").isEmpty else { throw Failure.unsupported }
        let result = try await request(server, "/ciphers/" + safe(id) + "/collections_v2", method:"PUT", body:["collectionIds":collections])
        var cipher = result["cipher"] is Object ? result.obj("cipher") : try await request(server, "/ciphers/" + id)
        cipher["collectionIds"] = collections
        try put(cipher)
    }

    // MARK: Save

    mutating func save(_ input: Object, server: Server, passkey: [String:String]? = nil) async throws -> String {
        try await send(input, body:encode(input,passkey:passkey), server:server)
    }
    private mutating func send(_ input: Object, body: Object, server: Server) async throws -> String {
        let id = input.str("id")
        let result = try await request(server, id.isEmpty ? "/ciphers" : "/ciphers/" + id, method:id.isEmpty ? "POST" : "PUT", body:body)
        let saved = try result.required("id")
        guard id.isEmpty || saved == id else { throw Failure.changed }
        try put(result)
        _ = try find(saved)
        return saved
    }

    // MARK: Offline

    // Send what is waiting, then take the server's copy. A change the server can't take stays queued.
    mutating func synchronize(_ server: Server, queue: OfflineQueue, check: () throws -> Void = {}) async throws -> ReplayReport {
        var report = ReplayReport()
        if try !queue.pending().isEmpty {
            var tokens = try key.decrypt(state.tokens)
            report = try await queue.replay(server, tokens:&tokens, check:check)
            state.tokens = try key.encrypt(tokens)
            if report.offline { throw Failure.network }
        }
        let named = try queue.named()
        try await fetch(server)
        try queue.synced()
        report.created.merge(named.mapValues(\.id)) { a, _ in a }
        try overlay(queue)
        return report
    }
    // Show waiting changes on top of the saved copy, except where one needs a decision.
    mutating func overlay(_ queue: OfflineQueue) throws {
        let pending = try queue.pending()
        let stopped = Set(pending.filter { $0.problem != nil }.map(\.cipher))
        for change in pending where !stopped.contains(change.cipher) {
            try apply(change.kind, change.cipher, body:change.body?.object(), favorite:change.favorite)
        }
    }
    private mutating func apply(_ kind: Mutation.Kind, _ id: String, body: Object? = nil, favorite: Bool? = nil) throws {
        let now = timestamp()
        try rewrite { sync in
            var rows = sync.rows("ciphers")
            if kind == .create, var cipher = body, !rows.contains(where:{ $0.str("id") == id }) {
                for name in ["encryptedFor","lastKnownRevisionDate","attachments2"] { cipher[name] = nil }
                cipher["id"] = id
                cipher["revisionDate"] = "local"
                cipher["edit"] = true
                cipher["viewPassword"] = true
                rows.append(cipher)
            }
            guard let i = rows.firstIndex(where:{ $0.str("id") == id }) else { sync["ciphers"] = rows; return }
            switch kind {
            case .create: break
            case .update:
                for (name,value) in body ?? [:] where !["id","encryptedFor","lastKnownRevisionDate","attachments2"].contains(name) {
                    rows[i][name] = value
                }
            case .delete: rows[i]["deletedDate"] = now
            case .restore: rows[i]["deletedDate"] = NSNull()
            case .archive: rows[i]["archivedDate"] = now
            case .unarchive: rows[i]["archivedDate"] = NSNull()
            case .favorite: rows[i]["favorite"] = favorite ?? false
            }
            sync["ciphers"] = rows
        }
    }
    // Waiting changes go first. True when the server can't be reached.
    private mutating func drain(_ server: Server, _ queue: OfflineQueue) async throws -> (offline: Bool, created: [String:String]) {
        guard try !queue.pending().isEmpty || !queue.named().isEmpty else { return (false,[:]) }
        do { return (false, try await synchronize(server, queue:queue).created) }
        catch Failure.network { return (true,[:]) }
    }
    private func decided(_ id: String, _ queue: OfflineQueue) throws {
        // A change to this item is waiting for a decision: don't stack more on it.
        let id = try queue.named()[id]?.id ?? id
        guard try !queue.pending().contains(where:{ $0.cipher == id && $0.problem != nil }) else { throw Failure.conflict }
    }

    // Save now, or keep it for later when the server can't be reached.
    mutating func save(_ input: Object, server: Server, queue: OfflineQueue) async throws -> String {
        var input = input
        var id = input.str("id")
        // Our own waiting changes move the revision when they are sent; that isn't someone else's edit.
        let ours = try queue.pending().contains { $0.cipher == id } || queue.named()[id] != nil
        let current = try !id.isEmpty && input.str("revision") == any(id).raw.str("revisionDate")
        let drained = try await drain(server, queue)
        if let named = drained.created[id] { id = named; input["id"] = named }
        try decided(id, queue)
        if ours && current && !drained.offline { input["revision"] = try find(id).raw.str("revisionDate") }
        var body = try encode(input)
        var attempted = false
        if !drained.offline && !id.hasPrefix("local-") {
            do { return try await send(input, body:body, server:server) }
            catch Failure.network { attempted = true }
        }
        if id.isEmpty {
            let local = try queue.create(body, attempted:attempted)
            try apply(.create, local, body:body)
            return local
        }
        if id.hasPrefix("local-") { body["id"] = nil }
        try queue.update(id, body:body)
        try apply(.update, id, body:body)
        return id
    }

    // Trash, restore, archive and favorite, now or queued.
    mutating func change(_ kind: Mutation.Kind, _ id: String, favorite: Bool? = nil, server: Server, queue: OfflineQueue) async throws {
        var id = id
        let drained = try await drain(server, queue)
        if let named = drained.created[id] { id = named }
        try decided(id, queue)
        let item = try any(id)
        guard item.allowed else { throw Failure.authentication }
        // Archiving is per person, so a read-only shared item can be archived and starred too.
        if kind == .delete || kind == .restore { guard item.raw["edit"] as? Bool != false else { throw Failure.unsupported } }
        let revision = item.raw.str("revisionDate")
        if !drained.offline && !id.hasPrefix("local-") {
            do { return try await perform(kind, id, favorite:favorite, revision:revision, server:server) }
            catch Failure.network {}
        }
        try queue.add(kind, id, revision:revision, favorite:favorite)
        try apply(kind, id, favorite:favorite)
    }
    private mutating func unchanged(_ id: String, _ revision: String, _ server: Server) async throws -> Object {
        let remote = try await request(server, "/ciphers/" + safe(id))
        guard remote.str("revisionDate") == revision else { throw Failure.conflict }
        return remote
    }
    private mutating func perform(_ kind: Mutation.Kind, _ id: String, favorite: Bool?, revision: String, server: Server) async throws {
        let remote = try await unchanged(id, revision, server)
        let path = "/ciphers/" + id
        var result: Object
        switch kind {
        case .favorite:
            // The folder goes with it, or the server would move the item out of its folder.
            result = try await request(server, path + "/partial", method:"PUT",
                                       body:["favorite":favorite ?? false,"folderId":remote["folderId"] ?? NSNull()])
        default:
            result = try await request(server, path + "/" + kind.rawValue, method:"PUT")
        }
        // Delete answers with nothing: read the item back for its new dates.
        if result.str("id") != id { result = try await request(server, path) }
        guard result.str("id") == id else { throw Failure.changed }
        if kind == .archive || kind == .unarchive {
            guard !result.str("archivedDate").isEmpty == (kind == .archive) else { throw Failure.changed }
        }
        try put(result)
    }
    // Gone for good. Needs the server, and only from the trash.
    mutating func purge(_ id: String, server: Server) async throws {
        guard let item = trash.first(where:{ $0.id == id }), item.allowed,
              item.raw["edit"] as? Bool != false else { throw Failure.unsupported }
        _ = try await unchanged(id, item.raw.str("revisionDate"), server)
        _ = try await request(server, "/ciphers/" + safe(id), method:"DELETE")
        try rewrite { sync in sync["ciphers"] = sync.rows("ciphers").filter { $0.str("id") != id } }
    }
    mutating func removePasskey(_ id: String, credential: String, server: Server) async throws {
        _ = try await save(["id":id,"revision":try find(id).raw.str("revisionDate"),"removePasskey":credential], server:server)
    }
    mutating func replaceCipher(_ cipher: Object) throws { try put(cipher) }

    // MARK: Import

    mutating func importDocument(_ document: VaultDocument, server: Server) async throws {
        let userId = try state.sync.object().obj("profile").required("id")
        let body = try VaultTransfer.importRequest(document, key:key, userId:userId)
        _ = try await request(server, "/ciphers/import", method:"POST", body:body)
        try await fetch(server)
    }
}
