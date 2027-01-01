import AuthenticationServices
import Foundation
import os

// Where the logins iOS may suggest go. Tests substitute it.
protocol IdentityStore {
    func replace(_ identities: [any ASCredentialIdentity]) async throws
}
struct SystemIdentityStore: IdentityStore {
    func replace(_ identities: [any ASCredentialIdentity]) async throws {
        try await ASCredentialIdentityStore.shared.replaceCredentialIdentities(identities)
    }
}

// One publish at a time, in order, so an older vault never replaces a newer one.
// iOS refuses all of them while Ward is off in Settings and forgets them when it
// is turned off, so the app and the provider publish again whenever they can.
final class Publisher: @unchecked Sendable {
    static let shared = Publisher(SystemIdentityStore())
    private static let log = Logger(subsystem:"Ward",category:"AutoFill")
    private let store: IdentityStore
    private let lock = NSLock()
    private var last: Task<Bool,Never>?
    init(_ store: IdentityStore) { self.store = store }

    @discardableResult func publish(_ vault: Vault) -> Task<Bool,Never> {
        lock.withLock {
            let prior = last
            let next = Task.detached(priority:.utility) { [store] in
                _ = await prior?.value
                return await Self.send(vault.identities(),to:store)
            }
            last = next
            return next
        }
    }
    // After a sign-out or an account switch: iOS keeps nothing until that vault is opened.
    @discardableResult func clear() -> Task<Bool,Never> {
        lock.withLock {
            let prior = last
            let next = Task.detached(priority:.utility) { [store] in
                _ = await prior?.value
                return await Self.send([],to:store)
            }
            last = next
            return next
        }
    }
    // Counts and error codes only. Nothing from the vault is logged.
    private static func send(_ all: [any ASCredentialIdentity], to store: IdentityStore) async -> Bool {
        do {
            try await store.replace(all)
            log.notice("Published \(all.count,privacy:.public) identities")
            return true
        } catch {
            let failure = error as NSError
            log.error("Publishing \(all.count,privacy:.public) identities failed: \(failure.domain,privacy:.public) \(failure.code,privacy:.public)")
            return false
        }
    }
}

extension ASCredentialServiceIdentifier {
    // The page or app domain iOS asks for. Nil when it names no HTTPS site.
    var site: Site? {
        switch type {
        case .URL: return (try? Site(identifier)) ?? Site.named(identifier)
        case .domain: return Site.named(identifier)
        default: return nil
        }
    }
    // What to call a request Ward can't match.
    var name: String? {
        if #available(iOS 26.2, macOS 26.2, *), type == .app, let displayName, !displayName.isEmpty { return displayName }
        return identifier.isEmpty ? nil : URL(string:identifier)?.host ?? identifier
    }
}

extension Vault {
    func identities() -> [any ASCredentialIdentity] {
        var identities: [any ASCredentialIdentity] = []
        for item in active where item.type == 1 && item.published {
            let user = item.summary.str("username")
            for uri in Set(item.uris) {
                // Offered on HTTPS only, however the address was saved.
                guard let saved = Site.saved(uri), var parts = URLComponents(url:saved,resolvingAgainstBaseURL:false) else { continue }
                if parts.scheme?.lowercased() == "http", parts.port == 80 { parts.port = nil }
                parts.scheme = "https"
                guard let address = parts.string, let site = try? Site(address), item.matches(site) else { continue }
                let service = ASCredentialServiceIdentifier(identifier:address,type:.URL)
                if !item.login.str("password").isEmpty {
                    identities.append(ASPasswordCredentialIdentity(serviceIdentifier:service,user:user,recordIdentifier:item.id))
                }
                if !item.login.str("totp").isEmpty {
                    identities.append(ASOneTimeCodeCredentialIdentity(serviceIdentifier:service,label:user,recordIdentifier:item.id))
                }
            }
            for pk in (try? item.passkeys()) ?? [] where !item.rules.blocks(pk.rp.lowercased()) {
                identities.append(ASPasskeyCredentialIdentity(relyingPartyIdentifier:pk.rp,userName:pk.user,
                                    credentialID:pk.id,userHandle:pk.handle,recordIdentifier:item.id))
            }
        }
        return identities
    }
}
