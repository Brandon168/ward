import CryptoKit
import Foundation

struct Mutation: Codable, Identifiable, Equatable {
    enum Kind: String, Codable { case create, update, delete, restore, archive, unarchive, favorite }
    enum Problem: String, Codable {
        case changed   // the server's copy is newer
        case missing   // the server no longer has the item
        case rejected  // the server refused the request itself
    }
    var id = UUID()
    let kind: Kind
    // A server id, or "local-…" for an item not created yet.
    var cipher: String
    // The encrypted cipher JSON from Vault.encode (create, update).
    var body: Data?
    var favorite: Bool?
    // revisionDate of the copy this change was made from.
    var revision: String?
    var problem: Problem?
    var attempted = false
}

struct ReplayReport: Equatable {
    var applied = [UUID]()
    // Newly stopped by a conflict or refusal; they stay queued until resolved.
    var stopped = [Mutation]()
    var created = [String: String]()  // local id -> server id
    // The server couldn't be reached: the rest waits for next time.
    var offline = false
}

// Changes made while offline, sealed on disk and replayed first in, first out.
// A change is sent only if the server's copy is still the one it was made from.
// One item's problem holds back that item's later changes, never another item's.
//
// An update carries the whole item: build a second offline edit on top of the
// first (pending()), or the second will undo it.
struct OfflineQueue {
    static let filename = "ward.queue"
    // What the server called an item made offline, and its latest revision.
    struct Named: Codable, Equatable { var id: String, revision: String? }
    private struct State: Codable { var queue = [Mutation](); var named: [String:Named]? }
    let folder: URL
    private let file: SealedFile

    init(folder: URL, key: SymmetricKey, accountId: String) {
        self.folder = folder
        file = SealedFile(url:folder.appendingPathComponent(Self.filename), key:key, purpose:"ward.queue.v1:" + accountId)
    }

    func pending() throws -> [Mutation] { try file.read(State.self)?.queue ?? [] }
    private func change(_ body: (inout [Mutation]) throws -> Void) throws { try edit { try body(&$0.queue) } }
    private func edit(_ body: (inout State) throws -> Void) throws {
        try file.update(State.self) { stored in
            var state = stored ?? State()
            try body(&state)
            stored = state.queue.isEmpty && state.named?.isEmpty != false ? nil : state
        }
    }
    // Items created on the server while the vault still lists them under their local id: the connection
    // dropped before the next sync. Kept until one succeeds, so edits made meanwhile reach the right item.
    func named() throws -> [String:Named] { try file.read(State.self)?.named ?? [:] }
    func synced() throws { if try !named().isEmpty { try edit { $0.named = nil } } }

    // Returns the local id to use for later changes to the new item.
    @discardableResult
    func create(_ body: Object, attempted: Bool = false) throws -> String {
        let local = "local-" + UUID().uuidString.lowercased()
        let data = try body.json()
        try change { $0.append(Mutation(kind:.create, cipher:local, body:data, attempted:attempted)) }
        return local
    }
    func update(_ cipher: String, body: Object) throws {
        let data = try body.json()
        let named = try named()[cipher], cipher = named?.id ?? cipher
        let revision = named.map(\.revision) ?? body["lastKnownRevisionDate"] as? String
        // Without a revision there is nothing to check an overwrite against.
        guard cipher.hasPrefix("local-") || revision?.isEmpty == false else { throw Failure.invalid }
        try change { $0.append(Mutation(kind:.update, cipher:cipher, body:data, revision:revision)) }
    }
    func add(_ kind: Mutation.Kind, _ cipher: String, revision: String?, favorite: Bool? = nil) throws {
        let named = try named()[cipher], cipher = named?.id ?? cipher
        let revision = named.map(\.revision) ?? revision
        guard kind != .create, kind != .update, (kind == .favorite) == (favorite != nil),
              cipher.hasPrefix("local-") || revision?.isEmpty == false else { throw Failure.invalid }
        try change { $0.append(Mutation(kind:kind, cipher:cipher, favorite:favorite, revision:revision)) }
    }

    // "Keep theirs": drops every queued change to that item, as on the desktop. Each later
    // update carries the whole item, so it would bring the discarded change back.
    func discard(_ id: UUID) throws {
        try change { queue in
            guard let found = queue.first(where:{ $0.id == id }) else { return }
            queue.removeAll { $0.cipher == found.cipher }
        }
    }
    // "Keep mine": apply over the server's copy at this revision, along with
    // the later changes to the item that were made from the same copy.
    func retry(_ id: UUID, onto revision: String) throws {
        try change { queue in
            guard let i = queue.firstIndex(where:{ $0.id == id }) else { throw Failure.changed }
            let item = queue[i].cipher, old = queue[i].revision
            for j in queue.indices where j >= i && queue[j].cipher == item && queue[j].revision == old { queue[j].revision = revision }
            queue[i].problem = nil
        }
    }
    // Sign-out. Works even if the file can't be opened.
    func wipe() throws { try file.remove() }

    private func path(_ id: String) throws -> String {
        guard UUID(uuidString:id) != nil else { throw Failure.invalid }
        return "/ciphers/" + id
    }

    // Tokens may be refreshed: save them even when this throws (sign-in expired,
    // or locked). `check` should throw once the vault is locked or signed out.
    func replay(_ server: Server, tokens: inout Data, check: () throws -> Void = {}) async throws -> ReplayReport {
        // One replay at a time across the app and extensions, or creates double.
        let fd = open(folder.appendingPathComponent(Self.filename + ".replay").path, O_CREAT | O_RDWR, 0o600)
        guard fd >= 0 else { throw Failure.keychain }
        defer { close(fd) }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else { throw Failure.changed }

        var report = ReplayReport()
        while true {
            try check()
            let queue = try pending()
            var held = Set<String>()
            var next: Mutation?
            for op in queue {
                if op.problem != nil { held.insert(op.cipher) }
                // A change to an item whose create is still waiting has to wait too.
                else if !held.contains(op.cipher) && (op.kind == .create || !op.cipher.hasPrefix("local-")) { next = op; break }
            }
            guard let op = next else { return report }
            do {
                let outcome = try await send(op, server, &tokens, check)
                try check()
                switch outcome {
                case .done(let cipher, let revision):
                    try edit { state in
                        // Wiped or discarded meanwhile: don't write it back.
                        guard state.queue.contains(where:{ $0.id == op.id }) else { return }
                        state.queue.removeAll { $0.id == op.id }
                        if op.kind == .create, let cipher { state.named = (state.named ?? [:]).merging([op.cipher:Named(id:cipher,revision:revision)]) { $1 } }
                        else if let revision, let name = state.named?.first(where:{ $0.value.id == op.cipher && $0.value.revision == op.revision })?.key {
                            state.named?[name]?.revision = revision
                        }
                        for i in state.queue.indices where state.queue[i].cipher == op.cipher {
                            if op.kind == .create, let cipher {
                                state.queue[i].cipher = cipher
                                state.queue[i].revision = revision
                            } else if state.queue[i].revision == op.revision, let revision {
                                // Our own change moved the revision; later ones were made on top of it.
                                state.queue[i].revision = revision
                            }
                        }
                    }
                    report.applied.append(op.id)
                    if op.kind == .create, let cipher { report.created[op.cipher] = cipher }
                case .stopped(let problem):
                    var stopped = op
                    stopped.problem = problem
                    try mark(op.id) { $0.problem = problem }
                    report.stopped.append(stopped)
                }
            } catch Failure.network {
                report.offline = true
                return report
            } catch Failure.conflict {
                var stopped = op
                stopped.problem = .changed
                try mark(op.id) { $0.problem = .changed }
                report.stopped.append(stopped)
            } catch Failure.server(let status, let why) {
                // Busy or broken server: try again later.
                if status == 408 || status == 425 || status == 429 || status >= 500 || status < 400 { report.offline = true; return report }
                // Vaultwarden answers a stale edit with 400, not 409. (safeReason
                // drops repeated words, so match what survives of the message.)
                let problem: Mutation.Problem = why.contains("client copy") ? .changed : Self.gone(status, why) ? .missing : .rejected
                var stopped = op
                stopped.problem = problem
                try mark(op.id) { $0.problem = problem }
                report.stopped.append(stopped)
            }
        }
    }

    private func mark(_ id: UUID, _ edit: (inout Mutation) -> Void) throws {
        try change { queue in
            if let i = queue.firstIndex(where:{ $0.id == id }) { edit(&queue[i]) }
        }
    }
    private static func gone(_ status: Int, _ why: String) -> Bool {
        status == 404 || why.contains("Cipher") && why.contains("exist")
    }

    private enum Outcome {
        case done(cipher: String?, revision: String?)
        case stopped(Mutation.Problem)
    }
    private func send(_ op: Mutation, _ server: Server, _ tokens: inout Data, _ check: () throws -> Void) async throws -> Outcome {
        func done(_ cipher: Object) -> Outcome {
            .done(cipher:cipher["id"] as? String, revision:cipher["revisionDate"] as? String)
        }
        if op.kind == .create {
            guard let data = op.body else { return .stopped(.rejected) }
            let body = try data.object()
            // The answer to an earlier try may have been lost. The encrypted
            // name has a random IV, so it identifies that very request.
            if op.attempted {
                let list = try await server.request("/ciphers", tokens:&tokens, check:check)
                if let found = list.rows("data").first(where:{ $0.str("name") == body.str("name") }) { return done(found) }
            }
            try mark(op.id) { $0.attempted = true }
            let result = try await server.request("/ciphers", tokens:&tokens, method:"POST", body:body, check:check)
            _ = try result.required("id")
            return done(result)
        }
        let path = try path(op.cipher)
        let remote: Object
        do { remote = try await server.request(path, tokens:&tokens, check:check) }
        catch Failure.server(let status, let why) where Self.gone(status, why) {
            return op.kind == .delete ? .done(cipher:nil, revision:nil) : .stopped(.missing)
        }
        let revision = remote.str("revisionDate")
        let deleted = remote["deletedDate"] is String, archived = remote["archivedDate"] is String
        // Already as wanted: nothing to write, so nothing to overwrite.
        let satisfied: Bool
        switch op.kind {
        case .delete: satisfied = deleted
        case .restore: satisfied = !deleted
        case .archive: satisfied = archived
        case .unarchive: satisfied = !archived
        case .favorite: satisfied = remote["favorite"] as? Bool == op.favorite
        default: satisfied = false
        }
        // Later changes keep their own base: this revision may be someone else's.
        if satisfied { return .done(cipher:nil, revision:nil) }
        guard revision == op.revision else { return .stopped(.changed) }

        let result: Object
        switch op.kind {
        case .update:
            guard let data = op.body else { return .stopped(.rejected) }
            var body = try data.object()
            body["lastKnownRevisionDate"] = revision
            result = try await server.request(path, tokens:&tokens, method:"PUT", body:body, check:check)
        case .favorite:
            // The folder goes with it, or the server would move the item out of its folder.
            result = try await server.request(path + "/partial", tokens:&tokens, method:"PUT",
                body:["favorite":op.favorite ?? false, "folderId":remote["folderId"] ?? NSNull()], check:check)
        default:
            result = try await server.request(path + "/" + op.kind.rawValue, tokens:&tokens, method:"PUT", check:check)
        }
        if let next = result["revisionDate"] as? String { return .done(cipher:nil, revision:next) }
        // Delete answers with nothing. If this read fails, later changes to the
        // item stop as conflicts instead of guessing.
        let after = try? await server.request(path, tokens:&tokens, check:check)
        return .done(cipher:nil, revision:after?["revisionDate"] as? String)
    }
}
