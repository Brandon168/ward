import Foundation
import CryptoKit
import CommonCrypto
import Security

typealias Object = [String: Any]
enum Failure: Error { case invalid, locked, changed, network, rejected, unsupported, conflict, authentication }

extension Dictionary where Key == String, Value == Any {
    func str(_ key: String) -> String { self[key] as? String ?? "" }
    func rows(_ key: String) -> [Object] { self[key] as? [Object] ?? [] }
    func obj(_ key: String) -> Object { self[key] as? Object ?? [:] }
    func required(_ key: String) throws -> String {
        guard !str(key).isEmpty else { throw Failure.invalid }
        return str(key)
    }
    func json() throws -> Data { try JSONSerialization.data(withJSONObject: self) }
}

extension Data {
    init(url64: String) throws {
        let b64 = url64.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        guard let bytes = Data(base64Encoded: b64 + String(repeating: "=", count: (4 - b64.count % 4) % 4)) else { throw Failure.invalid }
        self = bytes
    }
    var url64: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    var digest: Data { Data(SHA256.hash(data: self)) }
    func object() throws -> Object {
        guard let obj = try JSONSerialization.jsonObject(with: self) as? Object else { throw Failure.invalid }
        return obj
    }
    static func random(_ count: Int) throws -> Data {
        var bytes = Data(count: count)
        guard bytes.withUnsafeMutableBytes({ SecRandomCopyBytes(kSecRandomDefault, count, $0.baseAddress!) }) == errSecSuccess else { throw Failure.invalid }
        return bytes
    }
}

struct KDF: Codable {
    let kdf, kdfIterations: Int
    let kdfMemory, kdfParallelism: Int?

    func derive(_ password: String, email: String, pinned: KDF? = nil) throws -> Data {
        let salt = Data(email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().utf8)
        let secret = Data(password.utf8)
        guard !secret.isEmpty, !salt.isEmpty else { throw Failure.invalid }
        if let p = pinned {
            guard kdf >= p.kdf, kdf != p.kdf || (kdfIterations >= p.kdfIterations &&
                (kdfMemory ?? 0) >= (p.kdfMemory ?? 0) && (kdfParallelism ?? 0) >= (p.kdfParallelism ?? 0)) else { throw Failure.rejected }
        }
        if kdf == 0 && (100_000...2_000_000).contains(kdfIterations) {
            return try Self.pbkdf(secret, salt, UInt32(kdfIterations))
        }
        guard kdf == 1, (2...10).contains(kdfIterations), let mem = kdfMemory, (16...1024).contains(mem),
              let lanes = kdfParallelism, (1...16).contains(lanes) else { throw Failure.rejected }
        var out = Data(count: 32)
        let status = secret.withUnsafeBytes { p in salt.digest.withUnsafeBytes { s in out.withUnsafeMutableBytes { result in
            argon2id_hash_raw(UInt32(kdfIterations), UInt32(mem * 1024), UInt32(lanes), p.baseAddress, p.count, s.baseAddress, s.count, result.baseAddress, result.count)
        }}}
        guard status == 0 else { throw Failure.invalid }
        return out
    }

    static func pbkdf(_ secret: Data, _ salt: Data, _ rounds: UInt32) throws -> Data {
        var out = Data(count: 32)
        let status = secret.withUnsafeBytes { p in salt.withUnsafeBytes { s in out.withUnsafeMutableBytes { result in
            CCKeyDerivationPBKDF(CCPBKDFAlgorithm(kCCPBKDF2), p.bindMemory(to: Int8.self).baseAddress, p.count,
                s.bindMemory(to: UInt8.self).baseAddress, s.count, CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256),
                rounds, result.bindMemory(to: UInt8.self).baseAddress, result.count)
        }}}
        guard status == kCCSuccess else { throw Failure.invalid }
        return out
    }
}

// Bitwarden type 2. Authenticate IV and ciphertext before passing anything to CommonCrypto.
struct VaultKey {
    let bytes: Data
    init(_ bytes: Data) throws {
        guard bytes.count == 64 else { throw Failure.invalid }
        self.bytes = bytes
    }
    init(master: Data) throws {
        func expand(_ label: String) -> Data {
            Data(HMAC<SHA256>.authenticationCode(for: Data(label.utf8) + [1], using: SymmetricKey(data: master)))
        }
        try self.init(expand("enc") + expand("mac"))
    }
    private var mac: SymmetricKey { SymmetricKey(data: bytes.suffix(32)) }
    private func cbc(_ input: Data, _ iv: Data, _ op: Int) throws -> Data {
        var out = Data(count: input.count + kCCBlockSizeAES128), written = 0
        let status = bytes.withUnsafeBytes { key in iv.withUnsafeBytes { vector in input.withUnsafeBytes { data in
            out.withUnsafeMutableBytes { result in
                CCCrypt(CCOperation(op), CCAlgorithm(kCCAlgorithmAES), CCOptions(kCCOptionPKCS7Padding),
                        key.baseAddress, 32, vector.baseAddress, data.baseAddress, data.count, result.baseAddress, result.count, &written)
            }
        }}}
        guard status == kCCSuccess else { throw Failure.invalid }
        return out.prefix(written)
    }
    func decrypt(_ value: String) throws -> Data {
        let p = value.dropFirst(2).split(separator: "|", omittingEmptySubsequences: false)
        guard value.hasPrefix("2."), p.count == 3, let iv = Data(base64Encoded: String(p[0])), iv.count == 16,
              let body = Data(base64Encoded: String(p[1])), let tag = Data(base64Encoded: String(p[2])),
              HMAC<SHA256>.isValidAuthenticationCode(tag, authenticating: iv + body, using: mac) else { throw Failure.authentication }
        return try cbc(body, iv, kCCDecrypt)
    }
    func text(_ value: String) throws -> String {
        if value.isEmpty { return "" }
        guard let s = String(data: try decrypt(value), encoding: .utf8) else { throw Failure.invalid }
        return s
    }
    func encrypt(_ data: Data) throws -> String {
        let iv = try Data.random(16), body = try cbc(data, iv, kCCEncrypt)
        let tag = Data(HMAC<SHA256>.authenticationCode(for: iv + body, using: mac))
        return "2." + [iv, body, tag].map { $0.base64EncodedString() }.joined(separator: "|")
    }
    func field(_ value: String) throws -> Any {
        if value.isEmpty { return NSNull() }
        return try encrypt(Data(value.utf8))
    }

    func organizations(_ profile: Object) throws -> [String: VaultKey] {
        let orgs = profile.rows("organizations").filter { !$0.str("key").isEmpty }
        guard !orgs.isEmpty else { return [:] }
        let der = try decrypt(profile.required("privateKey"))
        let attrs = [kSecAttrKeyType: kSecAttrKeyTypeRSA, kSecAttrKeyClass: kSecAttrKeyClassPrivate] as CFDictionary
        guard let rsa = SecKeyCreateWithData(der as CFData, attrs, nil) else { throw Failure.unsupported }
        var result = [String: VaultKey]()
        for org in orgs {
            let wrapped = org.str("key")
            guard wrapped.hasPrefix("4."), let body = Data(base64Encoded: String(wrapped.dropFirst(2))),
                  let key = SecKeyCreateDecryptedData(rsa, .rsaEncryptionOAEPSHA1, body as CFData, nil) else { throw Failure.invalid }
            result[try org.required("id")] = try VaultKey(key as Data)
        }
        return result
    }
}

func otp(_ input: String, now: TimeInterval = Date().timeIntervalSince1970) throws -> String {
    var seed = input, digits = 6, period = 30, algorithm = "SHA1"
    if input.lowercased().hasPrefix("otpauth:") {
        let query = URLComponents(string: input)?.queryItems ?? []
        func get(_ name: String) -> String? { query.first { $0.name == name }?.value }
        seed = get("secret") ?? ""
        digits = Int(get("digits") ?? "6") ?? 0
        period = Int(get("period") ?? "30") ?? 0
        algorithm = (get("algorithm") ?? algorithm).uppercased().replacingOccurrences(of: "-", with: "")
    }
    guard [6,8].contains(digits), (1...86400).contains(period) else { throw Failure.invalid }
    var key = Data(), bits = 0, buffer: UInt8 = 0
    for ch in seed.uppercased() where !ch.isWhitespace && ch != "=" && ch != "-" {
        guard let v = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567").firstIndex(of: ch) else { throw Failure.invalid }
        for shift in (0..<5).reversed() {
            buffer = buffer << 1 | UInt8((v >> shift) & 1)
            bits += 1
            if bits == 8 { key.append(buffer); bits = 0 }
        }
    }
    guard !key.isEmpty else { throw Failure.invalid }
    let counter = withUnsafeBytes(of: UInt64(now / Double(period)).bigEndian) { Data($0) }
    func sign<H: HashFunction>(_ h: H.Type) -> Data { Data(HMAC<H>.authenticationCode(for: counter, using: SymmetricKey(data: key))) }
    let tag: Data
    switch algorithm {
    case "SHA1": tag = sign(Insecure.SHA1.self)
    case "SHA256": tag = sign(SHA256.self)
    case "SHA512": tag = sign(SHA512.self)
    default: throw Failure.unsupported
    }
    let offset = Int(tag.last! & 15)
    let number = tag[offset..<offset+4].reduce(0) { ($0 << 8) | Int($1) } & 0x7fffffff
    return String(("00000000" + String(number)).suffix(digits))
}
