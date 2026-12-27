import Foundation
import CryptoKit

struct Passkey {
    let rp, user: String
    let id, handle: Data
    private let privateKey: String

    init(fields: Object, key: VaultKey) throws {
        func field(_ name: String) throws -> String { try key.text(fields.str(name)) }
        rp = try field("rpId")
        user = try field("userName")
        handle = try Data(url64:field("userHandle"))
        let credential = try field("credentialId")
        if let guid = UUID(uuidString:credential) { id = withUnsafeBytes(of:guid.uuid) { Data($0) } }
        else if credential.hasPrefix("b64.") { id = try Data(url64:String(credential.dropFirst(4))) }
        else { throw Failure.invalid }
        privateKey = try field("keyValue")
    }
    func sign(rp: String, hash: Data) throws -> (auth:Data, signature:Data) {
        guard self.rp == rp, !rp.isEmpty, hash.count == 32 else { throw Failure.invalid }
        let auth = Data(rp.utf8).digest + [0x1d,0,0,0,0]
        let key = try P256.Signing.PrivateKey(derRepresentation:Data(url64:privateKey))
        return try (auth,key.signature(for:auth + hash).derRepresentation)
    }
    // WebAuthn none attestation, ES256. The wire format matches bw.js.
    static func register(rp: String, user: String, handle: Data) throws -> (id:Data, attestation:Data, fields:[String:String]) {
        guard !rp.isEmpty, (1...64).contains(handle.count) else { throw Failure.invalid }
        let key = P256.Signing.PrivateKey()
        let guid = UUID(), id = withUnsafeBytes(of:guid.uuid) { Data($0) }
        let point = key.publicKey.x963Representation
        var cose = Data([0xa5,1,2,3,0x26,0x20,1,0x21,0x58,32])
        cose += point[1...32]
        cose += [0x22,0x58,32]
        cose += point.suffix(32)
        var auth = Data(rp.utf8).digest + [0x5d,0,0,0,0]
        auth += Data(repeating:0,count:17)
        auth += [16]
        auth += id + cose
        var att = Data([0xa3,0x63]) + Data("fmt".utf8) + [0x64]
        att += Data("none".utf8) + [0x67] + Data("attStmt".utf8)
        att += [0xa0,0x68]
        att += Data("authData".utf8) + [0x58,UInt8(auth.count)] + auth
        // CryptoKit exports SEC1 on some SDKs. Wrap SEC1 in a PKCS#8 PrivateKeyInfo for WebCrypto.
        let der = key.derRepresentation
        var pkcs8 = der
        if der.count == 121 {
            pkcs8 = Data([0x30,0x81,0x93,2,1,0,0x30,0x13,6,7,0x2a,0x86,0x48,0xce,0x3d,2,1,
                          6,8,0x2a,0x86,0x48,0xce,0x3d,3,1,7,4,0x79]) + der
        }
        return (id,att,["credentialId":guid.uuidString.lowercased(),"keyType":"public-key","keyAlgorithm":"ECDSA","keyCurve":"P-256",
                        "keyValue":pkcs8.url64,"rpId":rp,"rpName":rp,"userHandle":handle.url64,"userName":user,
                        "userDisplayName":user,"counter":"0","discoverable":"true"])
    }
}
