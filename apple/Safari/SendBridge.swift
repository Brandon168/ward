import Foundation
import CryptoKit

// Native messages may land in different processes. Bind each temporary
// encrypted chunk to the original selection, transfer and position.
private struct Transfer {
    static let sweepIdleSeconds: TimeInterval = 900
    static let activeIdleSeconds: TimeInterval = 120
    static let maxChunks = 400 // 400 * 256 KiB = 100 MiB Send file ceiling
    let folder: URL
    let key: SymmetricKey
    init(_ request: Object, ticket: String, store: Storage) throws {
        guard let id = UUID(uuidString:request.str("transfer")) else { throw Failure.invalid }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("WardSend")
        folder = root.appendingPathComponent(id.uuidString)
        key = SymmetricKey(data:Data(HMAC<SHA256>.authenticationCode(
            for:Data(("WardSend/" + id.uuidString + "/" + ticket).utf8),using:store.key)))
    }
    static func lastActivity(of dir: URL) -> Date? {
        let fm = FileManager.default
        let keys: Set<URLResourceKey> = [.contentModificationDateKey, .creationDateKey]
        func stamp(_ url: URL) -> Date? {
            let values = try? url.resourceValues(forKeys:keys)
            return values?.contentModificationDate ?? values?.creationDate
        }
        var latest = stamp(dir)
        for child in (try? fm.contentsOfDirectory(at:dir,includingPropertiesForKeys:Array(keys))) ?? [] {
            if let date = stamp(child), latest == nil || date > latest! { latest = date }
        }
        return latest
    }
    var exists: Bool {
        var isDir: ObjCBool = false
        return FileManager.default.fileExists(atPath:folder.path,isDirectory:&isDir) && isDir.boolValue
    }
    // Verify chunk 0 authenticates under this ticket's derived key before waiving fresh-deadline checks.
    private func ownsChunkZero() -> Bool {
        guard let data = try? Data(contentsOf:folder.appendingPathComponent("0")),
              let box = try? AES.GCM.SealedBox(combined:data),
              (try? AES.GCM.open(box,using:key,authenticating:Data("0".utf8))) != nil
        else { return false }
        return true
    }
    func isActive(idleLimit: TimeInterval = Self.activeIdleSeconds) -> Bool {
        guard exists, ownsChunkZero(), let latest = Self.lastActivity(of:folder) else { return false }
        return latest.timeIntervalSinceNow > -idleLimit
    }
    func touch() {
        try? FileManager.default.setAttributes([.modificationDate:Date()],ofItemAtPath:folder.path)
    }
    func write(_ request: Object) throws {
        guard let index = request["index"] as? Int, index >= 0, index < Self.maxChunks,
              let bytes = Data(base64Encoded:request.str("bytes")), !bytes.isEmpty, bytes.count <= 262144
        else { throw Failure.invalid }
        let fm = FileManager.default
        if index == 0 {
            let root = folder.deletingLastPathComponent()
            for url in (try? fm.contentsOfDirectory(at:root,includingPropertiesForKeys:[.contentModificationDateKey,.creationDateKey])) ?? [] {
                guard url.lastPathComponent != folder.lastPathComponent else { continue }
                if let date = Self.lastActivity(of:url),
                   date.timeIntervalSinceNow < -Self.sweepIdleSeconds { try? fm.removeItem(at:url) }
            }
            try fm.createDirectory(at:folder,withIntermediateDirectories:true)
        }
        let box = try AES.GCM.seal(bytes,using:key,authenticating:Data(String(index).utf8))
        guard let data = box.combined else { throw Failure.invalid }
        #if os(iOS)
        try data.write(to:folder.appendingPathComponent(String(index)),options:[.withoutOverwriting,.completeFileProtection])
        #else
        try data.write(to:folder.appendingPathComponent(String(index)),options:.withoutOverwriting)
        #endif
        touch()
    }
    func file(_ request: Object) throws -> SendFile {
        guard let count = request["chunks"] as? Int, count > 0, count <= Self.maxChunks else { throw Failure.invalid }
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
        let op = request.str("op")
        // A file transfer started inside the 60s unlock window (index 0) may
        // finish chunking and uploading past 60s as long as it stays active and
        // storage/tab/target remain current. Every other operation requires a
        // fresh 60s Selection ticket.
        let continuationTransfer: Transfer?
        if op == "chunk", let idx = request["index"] as? Int, idx > 0 {
            continuationTransfer = try Transfer(request,ticket:ticket,store:store)
        } else if op == "create", request["transfer"] != nil {
            continuationTransfer = try Transfer(request,ticket:ticket,store:store)
        } else {
            continuationTransfer = nil
        }
        var transferActive = false
        func validate() throws -> VaultKey {
            guard try store.isCurrent(version) else { throw Failure.locked }
            let allowAged = transferActive || (continuationTransfer?.isActive() == true)
            return try Selection.open(ticket,storage:store,state:state,target:target,tab:tab,
                                      requireFreshDeadline:!allowAged)
        }
        let key = try validate()
        if let continuationTransfer, continuationTransfer.isActive() {
            transferActive = true
            continuationTransfer.touch()
        }
        let action: SendAction
        var extra = Object()
        var transfer: Transfer?
        defer { if let transfer { try? FileManager.default.removeItem(at:transfer.folder) } }
        switch op {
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
            extra["notes"] = try Vault(state,key).active.filter { $0.type == 2 && $0.allowed }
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
                if let continuationTransfer { transfer = continuationTransfer }
                else { transfer = try Transfer(request,ticket:ticket,store:store) }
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
