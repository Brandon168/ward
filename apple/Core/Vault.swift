import Foundation

// The matching settings, sealed with the account's snapshot so the app, AutoFill and Safari agree.
struct MatchRules: Codable, Equatable {
    var defaultMatch = 0
    var blocked: [String] = []
    // A blocked host covers its subdomains too.
    func blocks(_ host: String) -> Bool { blocked.contains { host == $0 || host.hasSuffix("."+$0) } }
}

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
    // Reject patterns prone to catastrophic backtracking (ReDoS): overlong patterns, backreferences, lookarounds,
    // nested quantifiers on quantified/alternating groups, and excessive unbounded quantifiers.
    static func safeRegex(_ pattern: String) -> Bool {
        let chars = Array(pattern)
        guard !chars.isEmpty, chars.count <= 512 else { return false }
        struct Frame { var q = false; var a = false }
        var stack = [Frame()]
        var inClass = false, prevQuant = false, unbounded = 0
        var lastClosed: Frame? = nil
        var i = 0
        while i < chars.count {
            let ch = chars[i]
            if ch == "\\" {
                i += 1
                guard i < chars.count else { return false }
                let next = chars[i]
                if !inClass && ((next >= "1" && next <= "9") || next == "k") { return false }
                lastClosed = nil; prevQuant = false; i += 1; continue
            }
            if inClass {
                if ch == "]" { inClass = false }
                i += 1; continue
            }
            if ch == "[" { inClass = true; lastClosed = nil; prevQuant = false; i += 1; continue }
            if ch == "(" {
                if i + 2 < chars.count && chars[i + 1] == "?" && (chars[i + 2] == "=" || chars[i + 2] == "!" || chars[i + 2] == "<") {
                    return false
                }
                stack.append(Frame())
                lastClosed = nil; prevQuant = false; i += 1; continue
            }
            if ch == ")" {
                guard stack.count > 1 else { return false }
                let done = stack.removeLast()
                if done.q { stack[stack.count - 1].q = true }
                lastClosed = done; prevQuant = false; i += 1; continue
            }
            if ch == "|" { stack[stack.count - 1].a = true; lastClosed = nil; prevQuant = false; i += 1; continue }
            if ch == "+" || ch == "*" || ch == "{" {
                var repeatCount = true
                var isUnbounded = ch != "{"
                if ch == "{" {
                    var j = i + 1
                    while j < chars.count && ("0"..."9").contains(chars[j]) { j += 1 }
                    guard j > i + 1 && j < chars.count else { lastClosed = nil; prevQuant = false; i += 1; continue }
                    let lo = Int(String(chars[(i + 1)..<j])) ?? 0
                    var hi: Int? = lo
                    if chars[j] == "," {
                        j += 1
                        let startHi = j
                        while j < chars.count && ("0"..."9").contains(chars[j]) { j += 1 }
                        hi = j == startHi ? nil : (Int(String(chars[startHi..<j])) ?? Int.max)
                    }
                    guard j < chars.count && chars[j] == "}" else { lastClosed = nil; prevQuant = false; i += 1; continue }
                    i = j
                    repeatCount = (hi ?? Int.max) > 1
                    isUnbounded = hi == nil || hi! > 32
                }
                if i + 1 < chars.count && chars[i + 1] == "?" { i += 1 }
                if repeatCount {
                    if prevQuant { return false }
                    if let closed = lastClosed, closed.q || closed.a { return false }
                    stack[stack.count - 1].q = true
                    if isUnbounded { unbounded += 1; if unbounded > 6 { return false } }
                    prevQuant = true
                }
                lastClosed = nil; i += 1; continue
            }
            if ch == "?" { lastClosed = nil; prevQuant = false; i += 1; continue }
            lastClosed = nil; prevQuant = false; i += 1
        }
        return !inClass && stack.count == 1
    }
    // The same rules as matchesPage in bw.js. Pages are always HTTPS here.
    func matches(_ uri: String, mode: Any?) -> Bool {
        let kind = mode as? Int ?? (mode == nil || mode is NSNull ? 0 : -1)
        let page = url.absoluteString
        if kind == 3 { return page == uri }
        if kind == 4 {
            guard page.count <= 4096, Self.safeRegex(uri) else { return false }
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
    let trashed: Bool
    var rules = MatchRules()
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
        // "local-…": created offline, waiting for the server to name it.
        guard UUID(uuidString:id.hasPrefix("local-") ? String(id.dropFirst(6)) : id) != nil,
              let kind = cipher["type"] as? Int, (1...5).contains(kind) else { throw Failure.unsupported }
        type = kind
        trashed = cipher["deletedDate"] is String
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
        if trashed { fields["deletedDate"] = cipher.str("deletedDate") }
        summary = fields
    }
    // The app's list entry: the summary plus what rows, filters and search show. Never a password or a full number.
    func listing() -> Object {
        var row = summary
        row["favorite"] = raw["favorite"] as? Bool == true
        row["reprompt"] = raw["reprompt"] as? Int ?? 0
        row["edit"] = raw["edit"] as? Bool != false
        row["viewPassword"] = raw["viewPassword"] as? Bool != false
        row["revision"] = raw.str("revisionDate")
        for name in ["folderId","organizationId"] { if let value = raw[name] as? String { row[name] = value } }
        row["collectionIds"] = raw["collectionIds"] as? [String] ?? []
        let shown: [String:[String]] = ["card":["cardholderName","brand","number","expMonth","expYear"],
                                        "identity":["firstName","lastName","city","email","company"],
                                        "sshKey":["keyFingerprint"]]
        if let section = [3:"card",4:"identity",5:"sshKey"][type] {
            var values = [String:String]()
            for name in shown[section] ?? [] {
                guard var text = try? key.text(raw.obj(section).str(name)), !text.isEmpty else { continue }
                if name == "number" { text = String(text.suffix(4)) }
                values[name] = text
            }
            row[section] = values
        }
        return row
    }
    func matches(_ site: Site) -> Bool {
        guard allowed, !archived, !trashed, type == 1, !rules.blocks(site.host) else { return false }
        return zip(uris,login.rows("uris")).contains {
            let mode = $0.1["match"]
            return site.matches($0.0, mode:mode == nil || mode is NSNull ? rules.defaultMatch : mode)
        }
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
        if let section = [3:"card",4:"identity",5:"sshKey"][type] {
            result[section] = try fields(section)
        }
        let listed = listing()
        for name in ["favorite","reprompt","viewPassword","folderId","organizationId","collectionIds"] { result[name] = listed[name] }
        result["fields"] = try raw.rows("fields").map { field -> Object in
            ["type":field["type"] as? Int ?? 0,"name":try key.text(field.str("name")),
             "value":try key.text(field.str("value")),"linkedId":field["linkedId"] ?? NSNull()]
        }
        result["history"] = try raw.rows("passwordHistory").map { entry -> Object in
            ["password":try key.text(entry.str("password")),"at":entry.str("lastUsedDate")]
        }
        result["passkeys"] = try login.rows("fido2Credentials").map { entry -> Object in
            ["credentialId":try key.text(entry.str("credentialId")),"rpId":try key.text(entry.str("rpId")),
             "userName":try key.text(entry.str("userName")),"creationDate":entry.str("creationDate")]
        }
        result["attachments"] = try raw.rows("attachments").map { row -> Object in
            ["id":row.str("id"),"fileName":try key.text(row.str("fileName")),"sizeName":row.str("sizeName")]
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
        guard !archived, !trashed, !rules.blocks(site.host) else { throw Failure.invalid }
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
    "sshKey":["privateKey","publicKey","keyFingerprint"],
    "identity":["title","firstName","middleName","lastName","address1","address2","address3","city","state","postalCode","country","company","email","phone","ssn","username","passportNumber","licenseNumber"]
]

struct Vault {
    var state: Snapshot
    let key: VaultKey
    private(set) var items: [Item]
    // Vaultwarden keeps deleted items for 30 days. Only the app shows them.
    private(set) var trash: [Item]
    var rules: MatchRules { state.rules ?? MatchRules() }
    // What AutoFill and Safari may offer.
    var active: [Item] { items.filter { !$0.archived } }
    init(_ state: Snapshot, _ key: VaultKey, only id: String? = nil) throws {
        self.state = state
        self.key = key
        let sync = try state.sync.object()
        let orgs = try key.organizations(sync.obj("profile"))
        let rules = state.rules ?? MatchRules()
        let all: [Item] = sync.rows("ciphers").compactMap {
            if let id, $0.str("id") != id { return nil }
            // As on the desktop, one damaged record never hides the rest.
            guard var item = try? Item($0,user:key,orgs:orgs) else { return nil }
            item.rules = rules
            return item
        }
        items = all.filter { !$0.trashed }
        trash = all.filter(\.trashed)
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
        if let index = items.firstIndex(where:{ $0.id == id }) { try items[index].verify(password,in:state); return }
        guard let index = trash.firstIndex(where:{ $0.id == id }) else { throw Failure.changed }
        try trash[index].verify(password,in:state)
    }
    // Including the trash.
    func any(_ id: String) throws -> Item {
        if let item = trash.first(where:{ $0.id == id }) { return item }
        return try find(id)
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
        guard (1...5).contains(kind) else { throw Failure.invalid }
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
        if let favorite = input["favorite"] as? Bool { raw["favorite"] = favorite }
        if let reprompt = input["reprompt"] as? Int { raw["reprompt"] = reprompt == 1 ? 1 : 0 }
        if let folder = input["folderId"] { raw["folderId"] = folder as? String ?? NSNull() }
        if let custom = input["fields"] as? [Object] {
            raw["fields"] = try custom.map { field -> Object in
                ["type":field["type"] as? Int ?? 0,"name":try k.field(field.str("name")),
                 "value":try k.field(field.str("value")),"linkedId":field["linkedId"] ?? NSNull()]
            }
        }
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
            let previous = login.rows("uris")
            let chosen = input["match"] as? [Any]
            let modesChanged = chosen.map { $0.map { $0 as? Int } != previous.map { $0["match"] as? Int } } ?? false
            if let sites = input["uris"] as? [String], sites != old?.uris || modesChanged {
                login["uris"] = try sites.enumerated().map { n, uri -> Object in
                    let i = old?.uris.firstIndex(of:uri) ?? n
                    var mode: Any = i < previous.count ? previous[i]["match"] ?? NSNull() : NSNull()
                    if let chosen, n < chosen.count { mode = chosen[n] }
                    return try ["uri":k.field(uri),"uriChecksum":k.field(Data(uri.utf8).digest.base64EncodedString()),"match":mode]
                }
                login.removeValue(forKey:"uri")
            }
            if let credential = input["removePasskey"] as? String {
                login["fido2Credentials"] = try login.rows("fido2Credentials").filter { try k.text($0.str("credentialId")) != credential }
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
            let section = kind == 3 ? "card" : kind == 4 ? "identity" : "sshKey"
            var fields = raw.obj(section)
            for name in editable[section] ?? [] {
                if let value = input.obj(section)[name] as? String { fields[name] = try k.field(value) }
            }
            raw[section] = fields
        }
        return raw
    }
}
