import Foundation
import CryptoKit

// Native messages may land in different processes. Bind each temporary
// encrypted chunk to the original selection, transfer and position.
private struct Transfer {
    let folder: URL
    let key: SymmetricKey
    init(_ request: Object, ticket: String, store: Storage) throws {
        guard let id = UUID(uuidString:request.str("transfer")) else { throw Failure.invalid }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("WardSend")
        folder = root.appendingPathComponent(id.uuidString)
        key = SymmetricKey(data:Data(HMAC<SHA256>.authenticationCode(
            for:Data(("WardSend/" + id.uuidString + "/" + ticket).utf8),using:store.key)))
    }
    func write(_ request: Object) throws {
        guard let index = request["index"] as? Int, index >= 0,
              let bytes = Data(base64Encoded:request.str("bytes")), !bytes.isEmpty, bytes.count <= 262144
        else { throw Failure.invalid }
        if index == 0 {
            let fm = FileManager.default, root = folder.deletingLastPathComponent()
            for url in (try? fm.contentsOfDirectory(at:root,includingPropertiesForKeys:[.creationDateKey])) ?? [] {
                if let date = try? url.resourceValues(forKeys:[.creationDateKey]).creationDate,
                   date.timeIntervalSinceNow < -60 { try? fm.removeItem(at:url) }
            }
            try fm.createDirectory(at:folder,withIntermediateDirectories:true)
        }
        let box = try AES.GCM.seal(bytes,using:key,authenticating:Data(String(index).utf8))
        guard let data = box.combined else { throw Failure.invalid }
        try data.write(to:folder.appendingPathComponent(String(index)),options:.withoutOverwriting)
    }
    func file(_ request: Object) throws -> SendFile {
        guard let count = request["chunks"] as? Int, count > 0 else { throw Failure.invalid }
        return SendFile(name:try request.required("filename")) { consume in
            for index in 0..<count {
                let data = try Data(contentsOf:folder.appendingPathComponent(String(index)))
                let box = try AES.GCM.SealedBox(combined:data)
                try consume(AES.GCM.open(box,using:key,authenticating:Data(String(index).utf8)))
            }
        }
    }
}

enum SendBridge {
    static func run(_ request: Object, store: Storage, target: String, tab: Int,
                    transport: Server.Transport? = nil) async throws -> Object {
        guard var state = try store.read() else { throw Failure.locked }
        let ticket = try request.required("ticket"), version = state.version
        func validate() throws -> VaultKey {
            guard try store.isCurrent(version) else { throw Failure.locked }
            return try Selection.open(ticket,storage:store,state:state,target:target,tab:tab)
        }
        let key = try validate()
        let action: SendAction
        var extra = Object()
        var transfer: Transfer?
        defer { if let transfer { try? FileManager.default.removeItem(at:transfer.folder) } }
        switch request.str("op") {
        case "check": return [:]
        case "chunk":
            try Transfer(request,ticket:ticket,store:store).write(request)
            return [:]
        case "note":
            let id = try request.required("id")
            let item = try Vault(state,key,only:id).find(id)
            guard item.type == 2, item.allowed else { throw Failure.invalid }
            let detail = try item.detail()
            _ = try validate()
            return try ["name":detail.str("name"),"text":detail.required("notes")]
        case "list":
            extra["notes"] = try Vault(state,key).items.filter { $0.type == 2 && $0.allowed }
                .map { ["id":$0.id,"name":$0.summary.str("name")] }
            action = .list
        case "delete":
            guard let id = UUID(uuidString:request.str("id")) else { throw Failure.invalid }
            action = .delete(id)
        case "create":
            var draft = SendDraft(name:request.str("name"),text:request.str("text"),password:request.str("password"))
            draft.days = request["days"] as? Int ?? 7
            draft.limit = request["limit"] as? Int ?? 0
            draft.hidden = request["hidden"] as? Bool ?? true
            draft.hideEmail = request["hideEmail"] as? Bool ?? false
            if request["transfer"] != nil {
                transfer = try Transfer(request,ticket:ticket,store:store)
                draft.file = try transfer?.file(request)
            }
            action = .create(draft)
        default: throw Failure.unsupported
        }
        let server = try Server(state.server,transport:transport)
        var tokens = try key.decrypt(state.tokens)
        let before = tokens
        let result: Result<[WardSend],Error>
        do {
            result = .success(try await server.sends(action,owner:key,tokens:&tokens) { _ = try validate() })
        } catch { result = .failure(error) }
        _ = try validate()
        if tokens != before {
            state.tokens = try key.encrypt(tokens)
            try store.commit(&state,replacing:version)
            // Rotation invalidates this selection. Never extend its lifetime.
            extra = ["locked":true]
            return extra
        }
        extra["items"] = try result.get().map { item -> Object in
            ["id":item.id,"name":item.name,"content":item.content,"link":item.link,
             "deletion":item.deletion,"disabled":item.disabled,"protected":item.protected,"accesses":item.accesses]
        }
        return extra
    }
}
