import Foundation

struct Site {
    let url: URL
    let host: String
    // The registrable domain, plus those the server lists as the same site.
    fileprivate(set) var domains: Set<String>
    init(_ address: String) throws {
        guard let u = URL(string: address), u.scheme == "https", let h = u.host, !h.isEmpty,
              u.user == nil, u.password == nil else { throw Failure.invalid }
        url = u
        host = h.lowercased()
        domains = [Suffixes.registrable(host)]
    }
    // A saved address as the desktop reads it: any case, scheme optional.
    static func saved(_ uri: String) -> URL? {
        let full = uri.range(of:"^[a-z][a-z0-9_+.-]*://",options:[.regularExpression,.caseInsensitive]) == nil ? "https://"+uri : uri
        guard let u = URL(string:full), let scheme = u.scheme?.lowercased(), ["http","https"].contains(scheme),
              let h = u.host, !h.isEmpty else { return nil }
        return u
    }
    private static func port(_ url: URL) -> Int? {
        url.port == (url.scheme?.lowercased() == "http" ? 80 : 443) ? nil : url.port
    }
    // The same rules as matchesPage in bw.js. Pages are always HTTPS here.
    func matches(_ uri: String, mode: Any?) -> Bool {
        let kind = mode as? Int ?? (mode == nil || mode is NSNull ? 0 : -1)
        let page = url.absoluteString
        if kind == 3 { return page == uri }
        if kind == 4 {
            let rule = try? NSRegularExpression(pattern:uri,options:.caseInsensitive)
            return rule?.firstMatch(in:page,range:NSRange(page.startIndex...,in:page)) != nil
        }
        guard (0...2).contains(kind), let saved = Self.saved(uri), let name = saved.host?.lowercased() else { return false }
        if kind == 0 {
            return name == host || domains.contains { name == $0 || name.hasSuffix("."+$0) } && domains.contains(Suffixes.registrable(name))
        }
        guard name == host, Self.port(saved) == Self.port(url) else { return false }
        return kind == 1 || saved.scheme?.lowercased() == "https" && (page.hasPrefix(uri) || page.hasPrefix(saved.absoluteString))
    }
}

struct Item {
    let raw: Object
    let key: VaultKey
    let id: String
    let type: Int
    // Kept, but out of the lists, search and AutoFill. Per user, so it doesn't move the revision.
    let archived: Bool
    let uris: [String]
    let login: Object
    let summary: Object
    private var verified = false
    var needsPassword: Bool { !verified && raw["viewPassword"] as? Bool != false && raw["reprompt"] as? Int == 1 }
    var allowed: Bool {
        let policy = raw["reprompt"]
        return raw["viewPassword"] as? Bool != false &&
            (policy == nil || policy is NSNull || policy as? Int == 0 || verified)
    }
    fileprivate mutating func verify(_ password: String, in snapshot: Snapshot) throws {
        guard needsPassword else { throw Failure.authentication }
        _ = try snapshot.unlock(password:password)
        verified = true
    }
    init(_ cipher: Object, user: VaultKey, orgs: [String: VaultKey]) throws {
        raw = cipher
        id = try cipher.required("id")
        guard UUID(uuidString:id) != nil, let kind = cipher["type"] as? Int, (1...4).contains(kind),
              cipher["deletedDate"] == nil || cipher["deletedDate"] is NSNull else { throw Failure.unsupported }
        type = kind
        archived = !cipher.str("archivedDate").isEmpty
        var k = user
        if !cipher.str("organizationId").isEmpty {
            guard let org = orgs[cipher.str("organizationId")] else { throw Failure.invalid }
            k = org
        }
        if !cipher.str("key").isEmpty { k = try VaultKey(k.decrypt(cipher.str("key"))) }
        key = k
        login = cipher.obj("login")
        let sites = login.rows("uris")
        uris = try sites.map { try k.text($0.str("uri")) }
        var fields: Object = try ["id":id,"type":type,"name":k.text(cipher.str("name")),"username":k.text(login.str("username")),
                                  "uris":uris,"m":sites.map { $0["match"] ?? NSNull() },"hasTotp":!login.str("totp").isEmpty]
        if archived { fields["archivedDate"] = cipher.str("archivedDate") }
        summary = fields
    }
    func matches(_ site: Site) -> Bool {
        guard allowed, !archived, type == 1 else { return false }
        return zip(uris,login.rows("uris")).contains { site.matches($0.0, mode:$0.1["match"]) }
    }
    func detail() throws -> Object {
        guard allowed else { throw Failure.authentication }
        var result = summary
        result["edit"] = raw["edit"] as? Bool != false
        result["revision"] = raw.str("revisionDate")
        result["notes"] = try key.text(raw.str("notes"))
        if type == 1 {
            for field in ["password","totp"] { result[field] = try key.text(login.str(field)) }
        }
        if type == 3 || type == 4 {
            let section = type == 3 ? "card" : "identity"
            result[section] = try fields(section)
        }
        return result
    }
    private func fields(_ section: String) throws -> Object {
        var values = Object()
        for name in editable[section] ?? [] {
            let text = try key.text(raw.obj(section).str(name))
            if !text.isEmpty { values[name] = text }
        }
        return values
    }
    func fill(_ site: Site, mode: String, tokens: [String] = []) throws -> Object {
        guard allowed else { throw Failure.authentication }
        guard !archived else { throw Failure.invalid }
        if type == 3 || type == 4 {
            guard mode == "form" else { throw Failure.invalid }
            let section = type == 3 ? "card" : "identity"
            let mapping: [String:[String]] = [
                "cc-name":["cardholderName"],"cc-number":["number"],"cc-csc":["code"],"cc-exp-month":["expMonth"],
                "cc-exp-year":["expYear"],"cc-exp":["expMonth","expYear"],"name":["firstName","middleName","lastName"],
                "given-name":["firstName"],"additional-name":["middleName"],"family-name":["lastName"],"organization":["company"],
                "street-address":["address1","address2","address3"],"address-line1":["address1"],"address-line2":["address2"],
                "address-line3":["address3"],"address-level1":["state"],"address-level2":["city"],"postal-code":["postalCode"],
                "country":["country"],"country-name":["country"],"email":["email"],"tel":["phone"]]
            let names = Set(tokens.flatMap { mapping[$0] ?? [] })
            return try ["kind":section,"fields":fields(section).filter { names.contains($0.key) }]
        }
        guard matches(site), ["form","username","password"].contains(mode) else { throw Failure.invalid }
        var out: Object = ["kind":"login"]
        if mode != "password" { out["username"] = summary.str("username") }
        if mode != "username" { out["password"] = try key.text(login.str("password")) }
        return out
    }
    func passkeys() throws -> [Passkey] {
        guard allowed else { return [] }
        return try login.rows("fido2Credentials").map { try Passkey(fields:$0,key:key) }
    }
}
private let editable = [
    "card":["cardholderName","brand","number","expMonth","expYear","code"],
    "identity":["title","firstName","middleName","lastName","address1","address2","address3","city","state","postalCode","country","company","email","phone","ssn","username","passportNumber","licenseNumber"]
]

struct Vault {
    var state: Snapshot
    let key: VaultKey
    private(set) var items: [Item]
    // What AutoFill and Safari may offer.
    var active: [Item] { items.filter { !$0.archived } }
    init(_ state: Snapshot, _ key: VaultKey, only id: String? = nil) throws {
        self.state = state
        self.key = key
        let sync = try state.sync.object()
        let orgs = try key.organizations(sync.obj("profile"))
        items = sync.rows("ciphers").compactMap {
            if let id, $0.str("id") != id { return nil }
            if $0["deletedDate"] is String || !(1...4).contains($0["type"] as? Int ?? 0) { return nil }
            // As on the desktop, one damaged record never hides the rest.
            return try? Item($0,user:key,orgs:orgs)
        }
        guard items.count > 1 else { return }
        // Ward's order everywhere: by name, then username.
        let order = items.map { ($0.summary.str("name"),$0.summary.str("username")) }
        items = items.indices.sorted { a, b in
            let names = order[a].0.localizedCompare(order[b].0)
            return (names == .orderedSame ? order[a].1.localizedCompare(order[b].1) : names) == .orderedAscending
        }.map { items[$0] }
    }
    // Domain groups from the server's settings, joined when they overlap.
    func widen(_ site: Site) throws -> Site {
        let rules = try state.sync.object().obj("domains")
        var groups = rules["equivalentDomains"] as? [[String]] ?? []
        groups += rules.rows("globalEquivalentDomains").filter { $0["excluded"] as? Bool != true }.compactMap { $0["domains"] as? [String] }
        var site = site, joined = true
        while joined {
            joined = false
            for group in groups where !site.domains.isDisjoint(with:group) && !site.domains.isSuperset(of:group) {
                site.domains.formUnion(group)
                joined = true
            }
        }
        return site
    }
    func find(_ id: String) throws -> Item {
        guard let item = items.first(where:{ $0.id == id }) else { throw Failure.changed }
        return item
    }
    // Only the app session keeps a grant, scoped to one item in this revision.
    // Never change the encrypted record policy or publish a grant to extensions.
    mutating func verify(_ id: String, password: String) throws {
        guard let index = items.firstIndex(where:{ $0.id == id }) else { throw Failure.changed }
        try items[index].verify(password,in:state)
    }
    mutating func fetch(_ server: Server) async throws {
        var tokens = try key.decrypt(state.tokens)
        let sync = try await server.request("/sync", tokens:&tokens)
        state.tokens = try key.encrypt(tokens)
        try validateSync(sync, wrapped:state.protectedKey)
        guard try state.sync.object().obj("profile").str("id") == sync.obj("profile").str("id") else { throw Failure.changed }
        state.sync = try sync.json()
        self = try Vault(state,key)
    }

    func encode(_ input: Object, passkey: [String:String]? = nil) throws -> Object {
        let old = try input.str("id").isEmpty ? nil : find(input.str("id"))
        if let old {
            guard old.allowed, old.raw["edit"] as? Bool != false, !old.raw.str("revisionDate").isEmpty,
                  input.str("revision") == old.raw.str("revisionDate") else { throw Failure.conflict }
        }
        let kind = old?.type ?? input["type"] as? Int ?? 1
        guard (1...4).contains(kind) else { throw Failure.invalid }
        let k = old?.key ?? key
        var raw: Object = old?.raw ?? ["type":kind,"favorite":false,"reprompt":0,"organizationId":NSNull(),"folderId":NSNull()]
        raw["encryptedFor"] = try state.sync.object().obj("profile").required("id")
        raw["lastKnownRevisionDate"] = raw["revisionDate"]
        if raw["attachments"] != nil {
            var map = Object()
            for attachment in raw.rows("attachments") {
                map[try attachment.required("id")] = attachment.filter { ["fileName","key"].contains($0.key) }
            }
            raw["attachments2"] = map
            raw.removeValue(forKey:"attachments")
        }
        if old == nil || input["name"] != nil { raw["name"] = try k.field(input.required("name")) }
        if let notes = input["notes"] as? String { raw["notes"] = try k.field(notes) }
        if kind == 1 {
            var login = raw.obj("login")
            if let pass = input["password"] as? String, !login.str("password").isEmpty, try k.text(login.str("password")) != pass {
                let now = ISO8601DateFormatter().string(from:Date())
                raw["passwordHistory"] = Array(([["password":login.str("password"),"lastUsedDate":now]] + raw.rows("passwordHistory")).prefix(5))
                login["passwordRevisionDate"] = now
            }
            for name in ["username","password","totp"] {
                if let value = input[name] as? String { login[name] = try k.field(value) }
            }
            if let sites = input["uris"] as? [String], sites != old?.uris {
                let previous = login.rows("uris")
                login["uris"] = try sites.enumerated().map { n, uri -> Object in
                    let i = old?.uris.firstIndex(of:uri) ?? n
                    let mode: Any = i < previous.count ? previous[i]["match"] ?? NSNull() : NSNull()
                    return try ["uri":k.field(uri),"uriChecksum":k.field(Data(uri.utf8).digest.base64EncodedString()),"match":mode]
                }
                login.removeValue(forKey:"uri")
            }
            if let passkey {
                var fields = Object()
                for (name,value) in passkey { fields[name] = try k.field(value) }
                fields["creationDate"] = ISO8601DateFormatter().string(from:Date())
                login["fido2Credentials"] = [fields]
            }
            raw["login"] = login
        } else if kind == 2 {
            if old == nil { raw["secureNote"] = ["type":0] }
        } else {
            let section = kind == 3 ? "card" : "identity"
            var fields = raw.obj(section)
            for name in editable[section] ?? [] {
                if let value = input.obj(section)[name] as? String { fields[name] = try k.field(value) }
            }
            raw[section] = fields
        }
        return raw
    }

    mutating func save(_ input: Object, server: Server, passkey: [String:String]? = nil) async throws -> String {
        let body = try encode(input,passkey:passkey)
        let id = input.str("id")
        var tokens = try key.decrypt(state.tokens)
        let result = try await server.request(id.isEmpty ? "/ciphers" : "/ciphers/" + id, tokens:&tokens,
                                              method:id.isEmpty ? "POST" : "PUT", body:body)
        state.tokens = try key.encrypt(tokens)
        let saved = try result.required("id")
        guard id.isEmpty || saved == id else { throw Failure.changed }
        var sync = try state.sync.object()
        sync["ciphers"] = sync.rows("ciphers").filter { $0.str("id") != saved } + [result]
        state.sync = try sync.json()
        self = try Vault(state,key)
        _ = try find(saved)
        return saved
    }

    // Archive or unarchive (matching bw.js archiveCipher). Per user, so a read-only shared item can be archived too.
    // The reply is the whole cipher; it replaces the stored one, so a later edit sends its archivedDate back.
    mutating func setArchived(_ id: String, _ archived: Bool, server: Server) async throws {
        let item = try find(id)
        guard item.allowed else { throw Failure.authentication }
        var tokens = try key.decrypt(state.tokens)
        let result = try await server.request("/ciphers/" + item.id + (archived ? "/archive" : "/unarchive"), tokens:&tokens, method:"PUT")
        state.tokens = try key.encrypt(tokens)
        guard try result.required("id") == item.id, !result.str("archivedDate").isEmpty == archived else { throw Failure.changed }
        var sync = try state.sync.object()
        sync["ciphers"] = sync.rows("ciphers").map { $0.str("id") == item.id ? result : $0 }
        state.sync = try sync.json()
        self = try Vault(state,key)
    }

    // Soft-delete an item to Vaultwarden's 30-day trash (matching bw.js deleteCipher).
    mutating func delete(_ id: String, server: Server) async throws {
        let item = try find(id)
        guard item.allowed else { throw Failure.authentication }
        guard item.raw["edit"] as? Bool != false else { throw Failure.unsupported }
        var tokens = try key.decrypt(state.tokens)
        _ = try await server.request("/ciphers/" + item.id + "/delete", tokens:&tokens, method:"PUT")
        state.tokens = try key.encrypt(tokens)
        var sync = try state.sync.object()
        sync["ciphers"] = sync.rows("ciphers").filter { $0.str("id") != item.id }
        state.sync = try sync.json()
        self = try Vault(state,key)
    }
}
