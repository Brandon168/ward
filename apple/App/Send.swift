import CryptoKit
import Foundation

struct SendDraft {
    static let fileLimit = 10 * 1024 * 1024
    var name = "", text = "", password = ""
    var days = 7, limit = 0
    var hidden = true, hideEmail = false
    var file: (name:String, data:Data)?

    // Bitwarden Send uses HKDF-SHA256 with different salt and info
    // from the account key stretch. Only the seed goes in the fragment.
    static func derive(_ seed: Data) throws -> VaultKey {
        guard seed.count == 16 else { throw Failure.invalid }
        let key = HKDF<SHA256>.deriveKey(inputKeyMaterial:SymmetricKey(data:seed),
            salt:Data("bitwarden-send".utf8), info:Data("send".utf8), outputByteCount:64)
        return try VaultKey(key.withUnsafeBytes { Data($0) })
    }

    func seal(_ owner: VaultKey, seed: Data) throws -> (Object, Data?) {
        guard !name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty,
              (1...30).contains(days), limit >= 0 else { throw Failure.invalid }
        let key = try Self.derive(seed)
        var body: Object = [
            "key":try owner.encrypt(seed), "name":try key.field(name),
            "type":file == nil ? 0 : 1, "disabled":false, "hideEmail":hideEmail,
            "authType":password.isEmpty ? 2 : 1,
            "deletionDate":ISO8601DateFormatter().string(from:Date().addingTimeInterval(Double(days)*86400))
        ]
        if limit > 0 { body["maxAccessCount"] = limit }
        if !password.isEmpty {
            body["password"] = try KDF.pbkdf(Data(password.utf8),seed,100_000).base64EncodedString()
        }
        if let file {
            guard !file.data.isEmpty, file.data.count <= Self.fileLimit, !file.name.isEmpty else { throw Failure.invalid }
            let (iv, ciphertext, mac) = try key.sealedParts(file.data)
            let binary = Data([2]) + iv + mac + ciphertext
            body["file"] = ["fileName":try key.field(file.name)]
            body["fileLength"] = binary.count
            return (body, binary)
        }
        guard !text.isEmpty, text.utf8.count <= 100_000 else { throw Failure.invalid }
        body["text"] = ["text":try key.field(text), "hidden":hidden] as Object
        return (body,nil)
    }
}

struct WardSend: Identifiable {
    let id, name, link, content, deletion: String
    let disabled, protected: Bool
    let accesses: Int
    init(_ raw: Object, owner: VaultKey, server: Server) throws {
        id = try raw.required("id")
        let access = try raw.required("accessId")
        guard UUID(uuidString:id) != nil, access.count == 22,
              try Data(url64:access).url64 == access else { throw Failure.invalid }
        let seed = try owner.decrypt(raw.required("key"))
        let key = try SendDraft.derive(seed)
        name = try key.text(raw.required("name"))
        let value = raw["type"] as? Int == 1 ? raw.obj("file").str("fileName") : raw.obj("text").str("text")
        content = try key.text(value)
        link = server.origin + "/#/send/" + access + "/" + seed.url64
        deletion = String(raw.str("deletionDate").prefix(10))
        disabled = raw["disabled"] as? Bool == true
        protected = !raw.str("password").isEmpty || raw["authType"] as? Int == 1
        accesses = raw["accessCount"] as? Int ?? 0
    }
}

enum SendAction {
    case list, create(SendDraft), delete(UUID)
}

extension Server {
    func sends(_ action: SendAction, owner: VaultKey, tokens: inout Data) async throws -> [WardSend] {
        switch action {
        case .list:
            let response = try await request("/sends", tokens:&tokens)
            guard let rows = response["data"] as? [Object] else { throw Failure.invalid }
            return try rows.filter { [0,1].contains($0["type"] as? Int ?? -1) }
                .map { try WardSend($0,owner:owner,server:self) }
        case .delete(let id):
            _ = try await request("/sends/" + id.uuidString.lowercased(), tokens:&tokens, method:"DELETE")
            return []
        case .create(let draft):
            let seed = try Data.random(16)
            let (body, binary) = try draft.seal(owner, seed:seed)
            let response = try await request(binary == nil ? "/sends" : "/sends/file/v2",
                                             tokens:&tokens, method:"POST", body:body)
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
                    let filename = try body.obj("file").required("fileName")
                    let boundary = UUID().uuidString
                    var data = Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"data\"; filename=\"\(filename)\"\r\nContent-Type: application/octet-stream\r\n\r\n".utf8)
                    data.append(binary)
                    data.append(Data("\r\n--\(boundary)--\r\n".utf8))
                    _ = try await request(path + "/file/" + fileID, tokens:&tokens, method:"POST", upload:(boundary,data))
                }
                return [item]
            } catch {
                if binary != nil { _ = try? await request(path,tokens:&tokens,method:"DELETE") }
                throw error
            }
        }
    }
}
