import CommonCrypto
import CryptoKit
import Foundation

struct AttachmentInfo: Identifiable, Equatable, Sendable {
    let id, fileName, sizeName: String
    let size: Int64
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

// Vaultwarden / Bitwarden v2 attachments: a 64-byte key per file, wrapped with
// the item's key, and data laid out as [2][IV][HMAC][AES-256-CBC]. Nothing here
// holds a whole file in memory.
struct Attachments {
    // Fetch a download URL into a temporary file: (HTTP status, file). The URL
    // carries its own token and may be another origin, so no bearer goes with it.
    typealias Fetch = (URL) async throws -> (Int, URL)
    let server: Server
    var fetch: Fetch = Attachments.download

    static func download(_ url: URL) async throws -> (Int, URL) {
        guard url.scheme?.lowercased() == "https" else { throw Failure.address }
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        let session = URLSession(configuration:config, delegate:NoRedirect(), delegateQueue:nil)
        defer { session.finishTasksAndInvalidate() }
        do {
            let (file, response) = try await session.download(from:url)
            guard let http = response as? HTTPURLResponse else { throw Failure.network }
            return (http.statusCode, file)
        } catch let error as Failure { throw error } catch { throw Failure.network }
    }

    private static func row(_ id: String, _ item: Item) throws -> Object {
        guard item.allowed else { throw Failure.authentication }
        guard let row = item.raw.rows("attachments").first(where:{ $0.str("id") == id }) else { throw Failure.changed }
        return row
    }
    // Old attachments have no key of their own and use the item's.
    private static func key(_ row: Object, _ item: Item) throws -> VaultKey {
        row.str("key").isEmpty ? item.key : try VaultKey(item.key.decrypt(row.str("key")))
    }
    static func list(_ item: Item) throws -> [AttachmentInfo] {
        guard item.allowed else { throw Failure.authentication }
        return try item.raw.rows("attachments").map { row in
            AttachmentInfo(id:try row.required("id"), fileName:try item.key.text(row.str("fileName")), sizeName:row.str("sizeName"),
                           size:Int64(row.str("size")) ?? (row["size"] as? NSNumber)?.int64Value ?? 0)
        }
    }

    // Verify the MAC over the whole file before a single byte is decrypted,
    // then write beside the destination and move into place only when complete.
    static func decrypt(_ source: URL, to destination: URL, key: VaultKey, check: () throws -> Void = {}) throws {
        let input = try FileHandle(forReadingFrom:source)
        defer { try? input.close() }
        guard let head = try input.read(upToCount:49), head.count == 49, head.first == 2 else { throw Failure.authentication }
        let iv = head.subdata(in:1..<17), tag = head.subdata(in:17..<49)
        func chunks(_ use: (Data) throws -> Void) throws {
            try input.seek(toOffset:49)
            while let chunk = try input.read(upToCount:256*1024), !chunk.isEmpty {
                try Task.checkCancellation()
                try check()
                try use(chunk)
            }
        }
        var mac = HMAC<SHA256>(key:SymmetricKey(data:key.bytes.suffix(32)))
        mac.update(data:iv)
        try chunks { mac.update(data:$0) }
        let expected = Data(mac.finalize())
        // Constant time.
        guard zip(expected, tag).reduce(UInt8(0), { $0 | ($1.0 ^ $1.1) }) == 0 else { throw Failure.authentication }

        var ref: CCCryptorRef?
        let status = key.bytes.withUnsafeBytes { k in iv.withUnsafeBytes { vector in
            CCCryptorCreate(CCOperation(kCCDecrypt), CCAlgorithm(kCCAlgorithmAES), CCOptions(kCCOptionPKCS7Padding),
                            k.baseAddress, 32, vector.baseAddress, &ref)
        }}
        guard status == kCCSuccess, let cryptor = ref else { throw Failure.invalid }
        defer { CCCryptorRelease(cryptor) }
        let partial = destination.deletingLastPathComponent().appendingPathComponent("." + UUID().uuidString + ".part")
        var attributes = [FileAttributeKey: Any]()
        #if os(iOS)
        attributes[.protectionKey] = FileProtectionType.complete
        #endif
        guard FileManager.default.createFile(atPath:partial.path, contents:nil, attributes:attributes) else { throw Failure.invalid }
        defer { try? FileManager.default.removeItem(at:partial) }
        let output = try FileHandle(forWritingTo:partial)
        defer { try? output.close() }
        func write(_ chunk: Data?) throws {
            var buffer = Data(count:(chunk?.count ?? 0) + 16), count = 0
            let result = buffer.withUnsafeMutableBytes { out in
                guard let chunk else { return CCCryptorFinal(cryptor, out.baseAddress, out.count, &count) }
                return chunk.withUnsafeBytes { data in
                    CCCryptorUpdate(cryptor, data.baseAddress, data.count, out.baseAddress, out.count, &count)
                }
            }
            guard result == kCCSuccess else { throw Failure.invalid }
            try output.write(contentsOf:buffer.prefix(count))
        }
        try chunks { try write($0) }
        try write(nil)
        try output.close()
        try? FileManager.default.removeItem(at:destination)
        try FileManager.default.moveItem(at:partial, to:destination)
    }

    private func path(_ item: Item, _ id: String = "") throws -> String {
        let base = "/ciphers/" + item.id + "/attachment"
        if id.isEmpty { return base }
        // Server ids are hex; never let one change the request path.
        guard id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }) else { throw Failure.invalid }
        return base + "/" + id
    }

    // Returns the item's cipher as the server now has it. An empty file is refused.
    func upload(_ file: SendFile, to item: Item, tokens: inout Data, check: () throws -> Void = {}) async throws -> Object {
        guard item.allowed else { throw Failure.authentication }
        guard item.raw["edit"] as? Bool != false else { throw Failure.unsupported }
        let fileKey = try VaultKey(Data.random(64))
        let name = try item.key.encrypt(Data(file.name.utf8))
        // The encrypted multipart body is SendFile's, written once to a temporary file.
        let sealed = try file.seal(fileKey, filename:"attachment", check:check)
        let started = try await server.request(try path(item) + "/v2", tokens:&tokens, method:"POST",
            body:["key":try item.key.encrypt(fileKey.bytes), "fileName":name, "fileSize":sealed.length], check:check)
        let id = try started.required("attachmentId")
        do {
            // Only the server's own upload is supported (not Bitwarden's Azure one).
            guard started["fileUploadType"] as? Int == 0 else { throw Failure.unsupported }
            _ = try await server.request(try path(item, id), tokens:&tokens, method:"POST", upload:sealed, check:check)
        } catch {
            // Don't leave an entry with no data behind, even when cancelled.
            let server = server, entry = try path(item, id), held = tokens
            await Task {
                var held = held
                _ = try? await server.request(entry, tokens:&held, method:"DELETE")
            }.value
            throw error
        }
        return try await server.request("/ciphers/" + item.id, tokens:&tokens)
    }

    // Pin self-hosted attachment downloads to the configured server origin and
    // /attachments/<cipher>/<attachment> path (matching desktop attachments.js).
    // Bitwarden cloud hosts encrypted blobs on dedicated cloud storage domains.
    static func downloadURL(server: Server, link: String, cipher: String, attachment: String) throws -> URL {
        guard let base = URL(string: server.origin + "/"),
              let url = URL(string: link, relativeTo: base)?.absoluteURL else { throw Failure.address }
        if ["https://vault.bitwarden.com", "https://vault.bitwarden.eu"].contains(server.origin) {
            guard url.scheme?.lowercased() == "https", let host = url.host?.lowercased(), !host.isEmpty else {
                throw Failure.address
            }
            let cloudHost = host == "bitwarden.blob.core.windows.net"
                || host.hasSuffix(".blob.core.windows.net")
                || host.hasSuffix(".bitwarden.com")
                || host.hasSuffix(".bitwarden.eu")
            guard cloudHost else { throw Failure.address }
            return url
        }
        let expected = "/attachments/\(cipher)/\(attachment)"
        guard let range = url.path.range(of: expected) else { throw Failure.address }
        let suffix = String(url.path[range.lowerBound...])
        let query = url.query.map { "?\($0)" } ?? ""
        guard let pinned = URL(string: server.origin + suffix + query) else { throw Failure.address }
        return pinned
    }

    // Writes the decrypted file to `destination`.
    func download(_ id: String, of item: Item, to destination: URL, tokens: inout Data, check: () throws -> Void = {}) async throws {
        var row = try Self.row(id, item)
        let fresh = try await server.request(try path(item, id), tokens:&tokens, check:check)
        if !fresh.str("key").isEmpty { row["key"] = fresh.str("key") }
        let url = try Self.downloadURL(server:server, link:try fresh.required("url"), cipher:item.id, attachment:id)
        let (status, file) = try await fetch(url)
        defer { try? FileManager.default.removeItem(at:file) }
        guard status == 200 else { throw Failure.server(status, "") }
        try check()
        try Self.decrypt(file, to:destination, key:Self.key(row, item), check:check)
    }

    func delete(_ id: String, of item: Item, tokens: inout Data, check: () throws -> Void = {}) async throws {
        _ = try Self.row(id, item)
        guard item.raw["edit"] as? Bool != false else { throw Failure.unsupported }
        _ = try await server.request(try path(item, id), tokens:&tokens, method:"DELETE", check:check)
    }
}
