import AuthenticationServices
import Foundation

extension Vault {
    func publish() {
        var identities: [any ASCredentialIdentity] = []
        for item in items where item.type == 1 && item.allowed {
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
            for pk in (try? item.passkeys()) ?? [] {
                identities.append(ASPasskeyCredentialIdentity(relyingPartyIdentifier:pk.rp,userName:pk.user,
                                    credentialID:pk.id,userHandle:pk.handle,recordIdentifier:item.id))
            }
        }
        ASCredentialIdentityStore.shared.replaceCredentialIdentities(identities) { _,_ in }
    }
}
