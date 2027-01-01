import Foundation

// What the app's own screens ask of the open vault. Lock, epoch and commit rules live in Session.swift.
extension Session {
    static var filesFolder: URL { FileManager.default.temporaryDirectory.appendingPathComponent("WardFiles",isDirectory:true) }
    // Decrypted attachments are for the moment they are shared. Gone on lock and at launch.
    static func forgetFiles() { try? FileManager.default.removeItem(at:filesFolder) }

    func listing() throws -> Object {
        let (vault,store) = try current()
        let waiting = try queue(store,vault).pending()
        return ["items":(vault.items + vault.trash).map { $0.listing() },
                "folders":try vault.folders().map { ["id":$0.id,"name":$0.name] },
                "collections":try vault.collections().map { ["id":$0.id,"name":$0.name,"organizationId":$0.organizationId] },
                "pending":waiting.map { change -> Object in
                    ["id":change.id.uuidString,"kind":change.kind.rawValue,"problem":change.problem?.rawValue ?? "",
                     "name":(try? vault.any(change.cipher).summary.str("name")) ?? "An item"]
                }]
    }
    func detail(_ id: String) async throws -> Object {
        try await grant(id)
        let (vault,_) = try current()
        touch()
        return try vault.any(id).detail()
    }
    func save(_ input: Object) async throws -> String {
        if !input.str("id").isEmpty { try await grant(input.str("id")) }
        return try await write { vault,server,queue in
            let id = try await vault.save(input,server:server,queue:queue)
            if let chosen = input["collectionIds"] as? [String], !id.hasPrefix("local-"),
               !(try vault.find(id).raw.str("organizationId").isEmpty), // a copy of a shared item is personal
               Set(chosen) != Set(try vault.find(id).raw["collectionIds"] as? [String] ?? []) {
                try await vault.setCollections(id,chosen,server:server)
            }
            return id
        }
    }
    func change(_ kind: Mutation.Kind, _ id: String, favorite: Bool? = nil) async throws {
        try await grant(id)
        try await write { try await $0.change(kind,id,favorite:favorite,server:$1,queue:$2) }
    }
    func purge(_ id: String) async throws {
        try await grant(id)
        try await write { vault,server,_ in try await vault.purge(id,server:server) }
    }
    func removePasskey(_ id: String, credential: String) async throws {
        try await grant(id)
        try await write { vault,server,_ in try await vault.removePasskey(id,credential:credential,server:server) }
    }
    func saveFolder(_ id: String?, name: String) async throws -> String {
        try await write { vault,server,_ in try await vault.saveFolder(id,name:name,server:server) }
    }
    func deleteFolder(_ id: String) async throws {
        try await write { vault,server,_ in try await vault.deleteFolder(id,server:server) }
    }
    func sync() async throws {
        try await write(touching:false) { vault,server,queue in
            let version = vault.state.version, store = try self.current().1
            _ = try await vault.synchronize(server,queue:queue) { guard try store.isCurrent(version) else { throw Failure.locked } }
        }
    }
    // "Keep mine" sends the change over the server's current copy. Otherwise the change is dropped.
    func resolve(_ change: String, keepMine: Bool) async throws {
        guard let change = UUID(uuidString:change) else { throw Failure.invalid }
        try await write { vault,server,queue in
            guard let found = try queue.pending().first(where:{ $0.id == change }) else { return }
            if keepMine {
                guard found.problem == .changed else { throw Failure.unsupported }
                try await vault.fetch(server)
                try queue.retry(change,onto:vault.any(found.cipher).raw.str("revisionDate"))
            } else { try queue.discard(change) }
            _ = try await vault.synchronize(server,queue:queue)
        }
    }
    func health() throws -> VaultHealth {
        let (vault,_) = try current()
        return VaultHealth.analyze(vault.items)
    }

    // MARK: Import and export

    func export(csv: Bool) async throws -> (data: Data, omitted: Int) {
        try await confirmMaster(csv ? "Export every login, unencrypted" : "Export your vault, unencrypted")
        let (vault,_) = try current()
        let document = try VaultTransfer.export(sync:vault.state.sync.object(),key:vault.key)
        let left = document.omitted.values.reduce(0,+)
        if !csv { return (try VaultTransfer.json(document),left) }
        let file = VaultTransfer.csv(document)
        return (file.data,left + file.omitted)
    }
    func importVault(_ data: Data, csv: Bool) async throws {
        let document = try csv ? VaultTransfer.parseCSV(data) : VaultTransfer.parseJSON(data)
        try await write { vault,server,_ in try await vault.importDocument(document,server:server) }
    }

    // MARK: Attachments

    func addAttachment(_ id: String, file: URL) async throws {
        try await grant(id)
        let check = try unlockedCheck()
        try await write { vault,server,_ in
            var tokens = try vault.key.decrypt(vault.state.tokens)
            let cipher = try await Attachments(server:server).upload(SendFile(url:file),to:vault.find(id),tokens:&tokens,check:check)
            vault.state.tokens = try vault.key.encrypt(tokens)
            try vault.replaceCipher(cipher)
        }
    }
    func attachment(_ id: String, _ attachment: String) async throws -> URL {
        try await grant(id)
        let folder = Self.filesFolder.appendingPathComponent(UUID().uuidString,isDirectory:true)
        try FileManager.default.createDirectory(at:folder,withIntermediateDirectories:true)
        let check = try unlockedCheck()
        do { return try await write { vault,server,_ in
            let item = try vault.any(id)
            guard let info = try Attachments.list(item).first(where:{ $0.id == attachment }) else { throw Failure.changed }
            // The name is the server's to choose: keep only its last part.
            var name = (info.fileName as NSString).lastPathComponent
            if name.isEmpty || name == "." || name == ".." || name == "/" { name = "attachment" }
            let destination = folder.appendingPathComponent(name)
            var tokens = try vault.key.decrypt(vault.state.tokens)
            try await Attachments(server:server).download(attachment,of:item,to:destination,tokens:&tokens,check:check)
            vault.state.tokens = try vault.key.encrypt(tokens)
            return destination
        } } catch {
            // Locked meanwhile, or failed: nothing decrypted stays behind.
            try? FileManager.default.removeItem(at:folder)
            throw error
        }
    }
    func deleteAttachment(_ id: String, _ attachment: String) async throws {
        try await grant(id)
        try await write { vault,server,_ in
            var tokens = try vault.key.decrypt(vault.state.tokens)
            try await Attachments(server:server).delete(attachment,of:vault.find(id),tokens:&tokens)
            var cipher = try await server.request("/ciphers/" + id,tokens:&tokens)
            if cipher["attachments"] == nil { cipher["attachments"] = [Object]() }
            vault.state.tokens = try vault.key.encrypt(tokens)
            try vault.replaceCipher(cipher)
        }
    }

    // MARK: Live updates

    // The server and a current access token for the notification socket.
    func liveAccess() async throws -> (server: String, token: String) {
        try await write(touching:false) { vault,server,_ in
            var tokens = try vault.key.decrypt(vault.state.tokens)
            _ = try await server.request("/accounts/revision-date",tokens:&tokens)
            vault.state.tokens = try vault.key.encrypt(tokens)
            return (vault.state.server,try tokens.object().required("access_token"))
        }
    }
}
