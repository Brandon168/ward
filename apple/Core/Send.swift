import CryptoKit
import Foundation

struct SendDraft {
    var name = "", text = "", password = ""
    var days = 7, limit = 0
    var hidden = true, hideEmail = false
    var file: SendFile?
    var notes = "", disabled = false
    var deletionDate: String?, expirationDate: String?

    // Bitwarden Send uses HKDF-SHA256 with different salt and info
    // from the account key stretch. Only the seed goes in the fragment.
    static func derive(_ seed: Data) throws -> VaultKey {
        guard seed.count == 16 else { throw Failure.invalid }
        let key = HKDF<SHA256>.deriveKey(inputKeyMaterial:SymmetricKey(data:seed),
            salt:Data("bitwarden-send".utf8), info:Data("send".utf8), outputByteCount:64)
        return try VaultKey(key.withUnsafeBytes { Data($0) })
    }

    func seal(_ owner: VaultKey, seed: Data, editing: WardSend? = nil, check: () throws -> Void) throws -> (Object, SendUpload?) {
        guard !name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty,
              (1...30).contains(days), limit >= 0 else { throw Failure.invalid }
        guard editing == nil || (file == nil && editing?.editable == true),
              editing?.protected != true || password.isEmpty else { throw Failure.invalid }
        let key = try Self.derive(seed)
        var body: Object = [
            "key":try owner.encrypt(seed), "name":try key.field(name),
            "notes":try key.field(notes),
            "type":file != nil || editing?.isFile == true ? 1 : 0, "disabled":disabled, "hideEmail":hideEmail,
            "authType":password.isEmpty && editing?.protected != true ? 2 : 1,
            "deletionDate":deletionDate ?? ISO8601DateFormatter().string(from:Date().addingTimeInterval(Double(days)*86400))
        ]
        body["expirationDate"] = expirationDate
        if limit > 0 { body["maxAccessCount"] = limit }
        if !password.isEmpty {
            body["password"] = try KDF.pbkdf(Data(password.utf8),seed,100_000).base64EncodedString()
        }
        if editing?.isFile == true { return (body,nil) }
        if let file {
            guard !file.name.isEmpty else { throw Failure.invalid }
            let filename = try key.encrypt(Data(file.name.utf8))
            let upload = try file.seal(key,filename:filename,check:check)
            body["file"] = ["fileName":filename]
            body["fileLength"] = upload.length
            return (body, upload)
        }
        guard !text.isEmpty else { throw Failure.invalid }
        body["text"] = ["text":try key.field(text), "hidden":hidden] as Object
        return (body,nil)
    }
}

struct WardSend: Identifiable {
    let id, name, link, content, deletion: String
    let disabled, protected: Bool
    let accesses, limit: Int
    let hidden, hideEmail, isFile, editable: Bool
    let notes, deletionDate, revision: String
    let expiration: String?
    fileprivate let wrappedKey: String

    var editDraft: SendDraft {
        SendDraft(name:name,text:isFile ? "" : content,limit:limit,hidden:hidden,hideEmail:hideEmail,
                  notes:notes,disabled:disabled,deletionDate:deletionDate,expirationDate:expiration)
    }

    init(_ raw: Object, owner: VaultKey, server: Server) throws {
        id = try raw.required("id")
        let access = try raw.required("accessId")
        guard UUID(uuidString:id) != nil, access.count == 22,
              try Data(url64:access).url64 == access else { throw Failure.invalid }
        wrappedKey = try raw.required("key")
        let seed = try owner.decrypt(wrappedKey)
        let key = try SendDraft.derive(seed)
        name = try key.text(raw.required("name"))
        isFile = raw["type"] as? Int == 1
        notes = try key.text(raw.str("notes"))
        limit = raw["maxAccessCount"] as? Int ?? 0
        hidden = raw.obj("text")["hidden"] as? Bool ?? true
        hideEmail = raw["hideEmail"] as? Bool ?? false
        expiration = raw["expirationDate"] as? String
        revision = raw.str("revisionDate")
        // Vaultwarden cannot enforce recipient verification. Never rewrite a
        // restricted or unfamiliar Send as an ordinary link.
        let auth = raw["authType"] as? Int
        editable = (auth == 1 || auth == 2 || raw["authType"] == nil)
            && raw.str("emails").isEmpty && (raw["emails"] == nil || raw["emails"] is NSNull || raw["emails"] is String)
            && !revision.isEmpty && !raw.str("deletionDate").isEmpty
        let value = isFile ? raw.obj("file").str("fileName") : raw.obj("text").str("text")
        content = try key.text(value)
        link = server.origin + "/#/send/" + access + "/" + seed.url64
        deletionDate = raw.str("deletionDate")
        deletion = String(deletionDate.prefix(10))
        disabled = raw["disabled"] as? Bool == true
        protected = !raw.str("password").isEmpty || raw["authType"] as? Int == 1
        accesses = raw["accessCount"] as? Int ?? 0
    }
}

enum SendAction {
    case list, create(SendDraft), update(WardSend, SendDraft), removePassword(WardSend), delete(UUID)
}

extension Server {
    func sends(_ action: SendAction, owner: VaultKey, tokens: inout Data, check: () throws -> Void = {}) async throws -> [WardSend] {
        switch action {
        case .list:
            let response = try await request("/sends", tokens:&tokens,check:check)
            guard let rows = response["data"] as? [Object] else { throw Failure.invalid }
            return rows.filter { [0,1].contains($0["type"] as? Int ?? -1) }
                .compactMap { try? WardSend($0,owner:owner,server:self) } // a damaged one never hides the rest
        case .delete(let id):
            _ = try await request("/sends/" + id.uuidString.lowercased(), tokens:&tokens, method:"DELETE",check:check)
            return []
        case .update(let item, _), .removePassword(let item):
            guard item.editable, let id = UUID(uuidString:item.id) else { throw Failure.unsupported }
            let path = "/sends/" + id.uuidString.lowercased()
            // PUT replaces all settings. Avoid overwriting another client's changes.
            let current = try await request(path,tokens:&tokens,check:check)
            let latest = try WardSend(current,owner:owner,server:self)
            guard latest.editable, latest.id == item.id, latest.link == item.link,
                  latest.revision == item.revision, latest.protected == item.protected,
                  latest.isFile == item.isFile else { throw Failure.conflict }
            let response: Object
            let needsPassword: Bool
            if case .update(_, let draft) = action {
                let seed = try owner.decrypt(item.wrappedKey)
                let (body, _) = try draft.seal(owner,seed:seed,editing:item,check:check)
                response = try await request(path,tokens:&tokens,method:"PUT",body:body,check:check)
                needsPassword = item.protected || !draft.password.isEmpty
            } else {
                guard item.protected else { throw Failure.invalid }
                response = try await request(path + "/remove-password",tokens:&tokens,method:"PUT",check:check)
                needsPassword = false
            }
            let saved = try WardSend(response,owner:owner,server:self)
            guard saved.id == item.id, saved.link == item.link, saved.isFile == item.isFile,
                  saved.protected == needsPassword, saved.editable else { throw Failure.invalid }
            return [saved]
        case .create(let draft):
            let seed = try Data.random(16)
            let (body, binary) = try draft.seal(owner, seed:seed,check:check)
            let response = try await request(binary == nil ? "/sends" : "/sends/file/v2",
                                             tokens:&tokens, method:"POST", body:body,check:check)
            let raw = binary == nil ? response : response.obj("sendResponse")
            guard let id = UUID(uuidString:raw.str("id")) else { throw Failure.invalid }
            let path = "/sends/" + id.uuidString.lowercased()
            guard try owner.decrypt(raw.required("key")) == seed else { throw Failure.invalid }
            do {
                let item = try WardSend(raw,owner:owner,server:self)
                if let binary {
                    // Only direct, same-origin uploads. Never follow a server-supplied URL.
                    let fileID = try raw.obj("file").required("id")
                    guard response["fileUploadType"] as? Int == 0,
                          fileID.allSatisfy({ $0.isHexDigit || $0 == "-" }) else { throw Failure.unsupported }
                    _ = try await request(path + "/file/" + fileID, tokens:&tokens, method:"POST", upload:binary,check:check)
                }
                return [item]
            } catch {
                if binary != nil { _ = try? await request(path,tokens:&tokens,method:"DELETE",check:check) }
                throw error
            }
        }
    }
}
