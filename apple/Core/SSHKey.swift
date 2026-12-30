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
}
