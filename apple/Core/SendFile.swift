import CommonCrypto
import CryptoKit
import Foundation

struct SendFile {
    let name: String
    let read: (_ consume: (Data) throws -> Void) throws -> Void

    init(url: URL) {
        name = url.lastPathComponent
        read = { consume in
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            let input = try FileHandle(forReadingFrom:url)
            defer { try? input.close() }
            while let chunk = try input.read(upToCount:256*1024), !chunk.isEmpty {
                try consume(chunk)
            }
        }
    }
    init(name: String, read: @escaping ((Data) throws -> Void) throws -> Void) {
        self.name = name
        self.read = read
    }

    // Write the multipart body once. Patch the MAC ahead of the ciphertext
    // after the final padded block so neither pass needs a file-sized buffer.
    func seal(_ key: VaultKey, filename: String, check: () throws -> Void) throws -> SendUpload {
        let upload = SendUpload()
        let iv = try Data.random(16)
        var mac = HMAC<SHA256>(key:SymmetricKey(data:key.bytes.suffix(32)))
        mac.update(data:iv)
        var ref: CCCryptorRef?
        let status = key.bytes.withUnsafeBytes { k in iv.withUnsafeBytes { vector in
            CCCryptorCreate(CCOperation(kCCEncrypt),CCAlgorithm(kCCAlgorithmAES),CCOptions(kCCOptionPKCS7Padding),
                            k.baseAddress,32,vector.baseAddress,&ref)
        }}
        guard status == kCCSuccess, let cryptor = ref else { throw Failure.invalid }
        defer { CCCryptorRelease(cryptor) }
        let header = "--\(upload.boundary)\r\nContent-Disposition: form-data; name=\"data\"; filename=\"\(filename)\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        #if os(iOS)
        try Data(header.utf8).write(to:upload.url,options:[.withoutOverwriting,.completeFileProtection])
        #else
        try Data(header.utf8).write(to:upload.url,options:.withoutOverwriting)
        #endif
        let output = try FileHandle(forWritingTo:upload.url)
        defer { try? output.close() }
        let start = try output.seekToEnd()
        try output.write(contentsOf:Data([2]) + iv + Data(count:32))
        func write(_ chunk: Data?) throws {
            try Task.checkCancellation()
            try check()
            var buffer = Data(count:(chunk?.count ?? 0) + 16), count = 0
            let result = buffer.withUnsafeMutableBytes { out in
                guard let chunk else { return CCCryptorFinal(cryptor,out.baseAddress,out.count,&count) }
                return chunk.withUnsafeBytes { input in
                    CCCryptorUpdate(cryptor,input.baseAddress,input.count,out.baseAddress,out.count,&count)
                }
            }
            guard result == kCCSuccess else { throw Failure.invalid }
            buffer.count = count
            mac.update(data:buffer)
            try output.write(contentsOf:buffer)
        }
        var nonempty = false
        try read { chunk in
            if !chunk.isEmpty { nonempty = true; try write(chunk) }
        }
        guard nonempty else { throw Failure.invalid }
        try write(nil)
        upload.length = try output.offset() - start
        try output.write(contentsOf:Data("\r\n--\(upload.boundary)--\r\n".utf8))
        try output.seek(toOffset:start+17)
        try output.write(contentsOf:Data(mac.finalize()))
        try output.close()
        return upload
    }
}

final class SendUpload {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let boundary = UUID().uuidString
    var length: UInt64 = 0
    deinit { try? FileManager.default.removeItem(at:url) }
}
