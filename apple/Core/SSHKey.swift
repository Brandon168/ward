import CryptoKit
import Foundation

enum SSHKey {
    // What `ssh-keygen -l` prints for "type base64 comment". Empty when it isn't a public key line.
    static func fingerprint(_ publicKey: String) -> String {
        let parts = publicKey.split(whereSeparator: \.isWhitespace)
        guard parts.count > 1, parts[0].hasPrefix("ssh-") || parts[0].hasPrefix("ecdsa-"),
              let blob = Data(base64Encoded: String(parts[1])) else { return "" }
        return "SHA256:" + Data(SHA256.hash(data: blob)).base64EncodedString().replacingOccurrences(of: "=", with: "")
    }

    private static let magic = Data("openssh-key-v1\0".utf8)
    private static func u32(_ n: Int) -> Data { Data([24, 16, 8, 0].map { UInt8(truncatingIfNeeded: n >> $0) }) }
    private static func packed(_ data: Data) -> Data { u32(data.count) + data }

    // The stored fields for an OpenSSH private key file, as ssh-key.js reads them: the public key sits in the
    // header in the clear, even when the key has a passphrase. Nil when the text isn't one.
    static func parse(_ text: String) -> [String: String]? {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let head = "-----BEGIN OPENSSH PRIVATE KEY-----", tail = "-----END OPENSSH PRIVATE KEY-----"
        guard text.hasPrefix(head), text.hasSuffix(tail), text.count > head.count + tail.count,
              let data = Data(base64Encoded: String(text.dropFirst(head.count).dropLast(tail.count)).filter { !$0.isWhitespace }),
              data.starts(with: magic) else { return nil }
        var at = magic.count
        let bytes = [UInt8](data)
        func number() -> Int? {
            guard at + 4 <= bytes.count else { return nil }
            defer { at += 4 }
            return bytes[at..<at + 4].reduce(0) { $0 << 8 | Int($1) }
        }
        func string() -> Data? {
            guard let n = number(), n <= bytes.count - at else { return nil }
            defer { at += n }
            return Data(bytes[at..<at + n])
        }
        // cipher, kdf, kdf options, then exactly one key
        guard string() != nil, string() != nil, string() != nil, number() == 1, let blob = string(), blob.count > 4 else { return nil }
        let length = blob.prefix(4).reduce(0) { $0 << 8 | Int($1) }
        guard length <= blob.count - 4, let type = String(data: blob.dropFirst(4).prefix(length), encoding: .utf8) else { return nil }
        let publicKey = type + " " + blob.base64EncodedString()
        return ["privateKey": text + "\n", "publicKey": publicKey, "keyFingerprint": fingerprint(publicKey)]
    }

    // A new Ed25519 key in OpenSSH's own format, unencrypted, as Bitwarden stores it.
    static func generate(comment: String) -> [String: String] {
        let key = Curve25519.Signing.PrivateKey()
        let pub = key.publicKey.rawRepresentation, type = Data("ssh-ed25519".utf8)
        let check = u32(Int(UInt32.random(in: .min ... .max)))
        var secret = check + check + packed(type) + packed(pub) + packed(key.rawRepresentation + pub) + packed(Data(comment.utf8))
        var pad: UInt8 = 1
        while secret.count % 8 != 0 { secret.append(pad); pad += 1 }
        var file = magic + packed(Data("none".utf8)) + packed(Data("none".utf8)) + packed(Data())
        file += u32(1) + packed(packed(type) + packed(pub)) + packed(secret)
        let body = file.base64EncodedString(options: [.lineLength64Characters, .endLineWithLineFeed])
        return parse("-----BEGIN OPENSSH PRIVATE KEY-----\n" + body + "\n-----END OPENSSH PRIVATE KEY-----") ?? [:]
    }
}
