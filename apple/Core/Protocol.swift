import Foundation
import CryptoKit
import CommonCrypto
import OSLog
import Security

typealias Object = [String: Any]
enum Failure: Error {
    case invalid, locked, changed, network, rejected, unsupported, conflict, authentication, cancelled
    // Distinct login and storage failures so the UI can say what went wrong.
    // Never carries a secret: only a kind, a public HTTP status or a sanitized
    // server error code/message (see safeReason).
    case address, kdfUnsupported, twoStepUnsupported, twoStepCode, keychain, decrypt, server(Int, String)
}

// The server's own non-secret error code and message, cleaned for display and
// logs: printable ASCII only, no @-bearing words (could be an email), no long
// token-like runs, at most 120 characters.
func safeReason(_ json: Object) -> String {
    let parts = [json.str("error"), json.str("error_description"),
                 json.obj("ErrorModel").str("Message"), json.obj("errorModel").str("message"),
                 json.str("Message"), json.str("message")]
    var words = [String]()
    for part in parts where !part.isEmpty {
        let cleaned = String(part.unicodeScalars.map { scalar -> Character in
            (0x20...0x7e).contains(scalar.value) ? Character(scalar) : " "
        })
        for word in cleaned.split(separator: " ") {
            let w = String(word)
            if w.contains("@") || w.count > 40 { continue }
            if !words.contains(w) { words.append(w) }
        }
    }
    let text = words.joined(separator: " ")
    return text.count > 120 ? String(text.prefix(120)) : text
}

// Non-secret diagnostics: stages, HTTP status codes, OSStatus values and error
// kinds. Never log passwords, hashes, tokens, keys or email addresses.
let wardAuth = Logger(subsystem: "Ward", category: "auth")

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
                (kdfMemory ?? 0) >= (p.kdfMemory ?? 0) && (kdfParallelism ?? 0) >= (p.kdfParallelism ?? 0)) else { throw Failure.kdfUnsupported }
        }
        if kdf == 0 && (100_000...2_000_000).contains(kdfIterations) {
            return try Self.pbkdf(secret, salt, UInt32(kdfIterations))
        }
        guard kdf == 1, (2...10).contains(kdfIterations), let mem = kdfMemory, (16...1024).contains(mem),
              let lanes = kdfParallelism, (1...16).contains(lanes) else { throw Failure.kdfUnsupported }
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
    func sealedParts(_ data: Data) throws -> (Data, Data, Data) {
        let iv = try Data.random(16), body = try cbc(data, iv, kCCEncrypt)
        let tag = Data(HMAC<SHA256>.authenticationCode(for: iv + body, using: mac))
        return (iv, body, tag)
    }
    func encrypt(_ data: Data) throws -> String {
        let (iv, body, tag) = try sealedParts(data)
        return "2." + [iv, body, tag].map { $0.base64EncodedString() }.joined(separator: "|")
    }
    func field(_ value: String) throws -> Any {
        if value.isEmpty { return NSNull() }
        return try encrypt(Data(value.utf8))
    }

    // One DER element starting at `at`: its tag, the range of its contents and
    // the offset just past it. Definite lengths only, as DER requires.
    private static func der(_ bytes: [UInt8], _ at: Int) -> (tag: UInt8, body: Range<Int>, next: Int)? {
        guard at >= 0, at + 1 < bytes.count else { return nil }
        let tag = bytes[at]
        var cursor = at + 2, length = Int(bytes[at + 1])
        if length >= 0x80 {
            let count = length & 0x7f
            guard count > 0, count <= 4, cursor + count <= bytes.count else { return nil }
            length = 0
            for _ in 0..<count { length = length << 8 | Int(bytes[cursor]); cursor += 1 }
        }
        guard length >= 0, cursor + length <= bytes.count else { return nil }
        return (tag, cursor..<(cursor + length), cursor + length)
    }
    // Bitwarden and Vaultwarden store the account's organization RSA key as
    // PKCS#8 PrivateKeyInfo DER. SecKeyCreateWithData rejects that with
    // OSStatus -50; it wants the PKCS#1 RSAPrivateKey inside. A key that is
    // already PKCS#1 passes through untouched.
    static func pkcs1(_ der: Data) -> Data? {
        let bytes = [UInt8](der)
        guard let outer = Self.der(bytes, 0), outer.tag == 0x30,
              let version = Self.der(bytes, outer.body.lowerBound), version.tag == 0x02,
              let algorithm = Self.der(bytes, version.next), algorithm.tag == 0x30,
              let key = Self.der(bytes, algorithm.next), key.tag == 0x04 else { return nil }
        // rsaEncryption OID 1.2.840.113549.1.1.1. Only RSA decrypts "4." org keys.
        let oid: [UInt8] = [0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01]
        guard bytes[algorithm.body.lowerBound..<algorithm.next].starts(with: oid) else { return nil }
        let inner = Array(bytes[key.body])
        guard let head = Self.der(inner, 0), head.tag == 0x30, head.next == inner.count else { return nil }
        return Data(inner)
    }
    func organizations(_ profile: Object) throws -> [String: VaultKey] {
        let orgs = profile.rows("organizations").filter { !$0.str("key").isEmpty }
        guard !orgs.isEmpty else { return [:] }
        let der: Data
        do { der = try decrypt(profile.required("privateKey")) } catch {
            wardAuth.error("org key: profile privateKey unreadable")
            throw Failure.decrypt
        }
        let body = Self.pkcs1(der) ?? der
        let attrs = [kSecAttrKeyType: kSecAttrKeyTypeRSA, kSecAttrKeyClass: kSecAttrKeyClassPrivate] as CFDictionary
        guard let rsa = SecKeyCreateWithData(body as CFData, attrs, nil) else {
            wardAuth.error("org key: import failed, pkcs8 \(Self.pkcs1(der) != nil, privacy: .public)")
            throw Failure.decrypt
        }
        var result = [String: VaultKey]()
        for org in orgs {
            let wrapped = org.str("key")
            guard wrapped.hasPrefix("4."), let cipher = Data(base64Encoded: String(wrapped.dropFirst(2))),
                  let plain = SecKeyCreateDecryptedData(rsa, .rsaEncryptionOAEPSHA1, cipher as CFData, nil) else {
                wardAuth.error("org key: RSA-OAEP decrypt failed")
                throw Failure.decrypt
            }
            do { result[try org.required("id")] = try VaultKey(plain as Data) } catch {
                wardAuth.error("org key: decrypted key has the wrong size")
                throw Failure.decrypt
            }
        }
        wardAuth.info("org key: decrypted \(result.count, privacy: .public)")
        return result
    }
}

func otpDetails(_ input: String, now: TimeInterval = Date().timeIntervalSince1970) throws -> (code: String, left: Int, period: Int) {
    var seed = input, digits = 6, period = 30, algorithm = "SHA1"
    if input.lowercased().hasPrefix("otpauth:") {
        let parsed = URLComponents(string: input)
        guard parsed?.host?.lowercased() == "totp" else { throw Failure.unsupported }
        let query = parsed?.queryItems ?? []
        func get(_ name: String) -> String? { query.first { $0.name == name }?.value }
        seed = get("secret") ?? ""
        digits = Int(get("digits") ?? "6") ?? 0
        period = Int(get("period") ?? "30") ?? 0
        algorithm = (get("algorithm") ?? algorithm).uppercased().replacingOccurrences(of: "-", with: "")
    }
    guard [6,8].contains(digits), (1...86400).contains(period), now.isFinite, now >= 0 else { throw Failure.invalid }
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
    let seconds = UInt64(floor(now))
    let window = UInt64(period)
    let counter = withUnsafeBytes(of: (seconds / window).bigEndian) { Data($0) }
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
    let code = String(("00000000" + String(number)).suffix(digits))
    let left = period - Int(seconds % window)
    return (code: code, left: left, period: period)
}

func otp(_ input: String, now: TimeInterval = Date().timeIntervalSince1970) throws -> String {
    try otpDetails(input, now: now).code
}
