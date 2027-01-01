import Foundation
import CryptoKit

// Safari may create a new extension process per request. Only the popup keeps
// this encrypted, short-lived capability. Never give it to an injected script.
struct Selection: Codable {
    let target: String
    let tab: Int
    let version: UUID
    let key: Data
    let until: Date
    let uptime: TimeInterval

    func seal(_ storage: Storage) throws -> String {
        let box = try AES.GCM.seal(JSONEncoder().encode(self),using:storage.key,authenticating:Data("Safari.v1".utf8))
        guard let bytes = box.combined else { throw Failure.invalid }
        return bytes.base64EncodedString()
    }
    static func open(_ token: String, storage: Storage, state: Snapshot, target: String, tab: Int,
                     requireFreshDeadline: Bool = true, maxContinuationAge: TimeInterval = 1800) throws -> VaultKey {
        guard let bytes = Data(base64Encoded:token) else { throw Failure.locked }
        let data = try AES.GCM.open(AES.GCM.SealedBox(combined:bytes),using:storage.key,authenticating:Data("Safari.v1".utf8))
        let selection = try JSONDecoder().decode(Self.self,from:data)
        guard selection.target == target, selection.tab == tab, selection.version == state.version else {
            throw Failure.locked
        }
        let elapsed = ProcessInfo.processInfo.systemUptime - selection.uptime
        if requireFreshDeadline {
            guard selection.until > Date(), (0..<60).contains(elapsed) else {
                throw Failure.locked
            }
        } else {
            guard (0..<maxContinuationAge).contains(elapsed) else {
                throw Failure.locked
            }
        }
        return try VaultKey(selection.key)
    }
}
