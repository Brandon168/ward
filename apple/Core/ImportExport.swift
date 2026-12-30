import Foundation

// Bitwarden's unencrypted vault export (JSON and CSV), read and written.
// A document holds PLAINTEXT secrets: keep it in memory and hand the bytes
// straight to the person's chosen destination.
struct VaultDocument {
    var folders: [Object]  // {id, name}
    var items: [Object]    // Bitwarden export shape
    // Left out, by reason: organization, deleted, unreadable, unsupported.
    var omitted = [String: Int]()

    struct Summary: Equatable {
        var logins = 0, notes = 0, cards = 0, identities = 0, sshKeys = 0
        var folders = 0, favorites = 0, customFields = 0, uris = 0, passkeys = 0
        var total: Int { logins + notes + cards + identities + sshKeys }
    }
    // The dry run: what an import would add, or an export holds.
    var summary: Summary {
        var s = Summary()
        s.folders = folders.count
        for item in items {
            switch item["type"] as? Int {
            case 1: s.logins += 1
            case 2: s.notes += 1
            case 3: s.cards += 1
            case 4: s.identities += 1
            case 5: s.sshKeys += 1
            default: break
            }
            if item["favorite"] as? Bool == true { s.favorites += 1 }
            s.customFields += item.rows("fields").count
            s.uris += item.obj("login").rows("uris").count
            s.passkeys += item.obj("login").rows("fido2Credentials").count
        }
        return s
    }
}

// Says where an import is wrong. Never carries a value from the file.
struct ImportError: Error, Equatable, CustomStringConvertible {
    let place, problem: String
    var description: String { place + ": " + problem }
}

enum VaultTransfer {
    private static let sections = [3: "card", 4: "identity", 5: "sshKey"]
    private static let secretFields = [
        "card": ["cardholderName","brand","number","expMonth","expYear","code"],
        "identity": ["title","firstName","middleName","lastName","address1","address2","address3","city","state","postalCode",
                     "country","company","email","phone","ssn","username","passportNumber","licenseNumber"],
        "sshKey": ["privateKey","publicKey","keyFingerprint"],
    ]
    private static let passkeyFields = ["credentialId","keyType","keyAlgorithm","keyCurve","keyValue","rpId","userHandle",
                                        "userName","counter","rpName","userDisplayName","discoverable"]

    private static func isBool(_ value: Any) -> Bool { CFGetTypeID(value as CFTypeRef) == CFBooleanGetTypeID() }
    private static func int(_ value: Any?) -> Int? {
        guard let value, !isBool(value), let n = value as? NSNumber, Double(n.intValue) == n.doubleValue else { return nil }
        return n.intValue
    }

    // The one walk over an item's shape, used to decrypt (export), check (parse)
    // and encrypt (import). `secret` converts every field the server encrypts.
    private static func convert(_ item: Object, place: String, secret: (String) throws -> Any) throws -> Object {
        func fail(_ problem: String) -> ImportError { ImportError(place:place, problem:problem) }
        func text(_ object: Object, _ name: String) throws -> Any? {
            guard let value = object[name], !(value is NSNull) else { return nil }
            guard let string = value as? String else { throw fail(name + " must be text") }
            return try string.isEmpty ? nil : secret(string)
        }
        func copy(_ names: [String], from: Object, to: inout Object) throws {
            for name in names { if let value = try text(from, name) { to[name] = value } }
        }
        func object(_ parent: Object, _ name: String) throws -> Object? {
            guard let value = parent[name], !(value is NSNull) else { return nil }
            guard let object = value as? Object else { throw fail(name + " must be an object") }
            return object
        }
        func list(_ parent: Object, _ name: String) throws -> [Object] {
            guard let value = parent[name], !(value is NSNull) else { return [] }
            guard let rows = value as? [Object] else { throw fail(name + " must be a list") }
            return rows
        }

        guard let type = int(item["type"]), (1...5).contains(type) else { throw fail("unknown item type") }
        var out: Object = ["type":type]
        guard let name = try text(item, "name") else { throw fail("name is missing") }
        out["name"] = name
        try copy(["notes"], from:item, to:&out)
        if let favorite = item["favorite"], !(favorite is NSNull) {
            guard isBool(favorite) else { throw fail("favorite must be true or false") }
            out["favorite"] = favorite
        } else { out["favorite"] = false }
        let reprompt = item["reprompt"] is NSNull || item["reprompt"] == nil ? 0 : int(item["reprompt"])
        guard let reprompt, (0...1).contains(reprompt) else { throw fail("unknown reprompt value") }
        out["reprompt"] = reprompt

        let fields = try list(item, "fields").map { field -> Object in
            guard let kind = int(field["type"]), (0...3).contains(kind) else { throw fail("unknown custom field type") }
            var next: Object = ["type":kind]
            try copy(["name","value"], from:field, to:&next)
            if let linked = int(field["linkedId"]) { next["linkedId"] = linked }
            return next
        }
        if !fields.isEmpty { out["fields"] = fields }
        let history = try list(item, "passwordHistory").map { entry -> Object in
            var next = Object()
            try copy(["password"], from:entry, to:&next)
            if let date = entry["lastUsedDate"] as? String { next["lastUsedDate"] = date }
            return next
        }
        if !history.isEmpty { out["passwordHistory"] = history }

        if type == 1 {
            let source = try object(item, "login") ?? [:]
            var login = Object()
            try copy(["username","password","totp"], from:source, to:&login)
            let uris = try list(source, "uris").map { row -> Object in
                var next = Object()
                guard let uri = try text(row, "uri") else { throw fail("an address is empty") }
                next["uri"] = uri
                if let match = row["match"], !(match is NSNull) {
                    guard let mode = int(match), (0...5).contains(mode) else { throw fail("unknown URI match type") }
                    next["match"] = mode
                }
                return next
            }
            if !uris.isEmpty { login["uris"] = uris }
            let keys = try list(source, "fido2Credentials").map { row -> Object in
                var next = Object()
                try copy(passkeyFields, from:row, to:&next)
                if let date = row["creationDate"] as? String { next["creationDate"] = date }
                return next
            }
            if !keys.isEmpty { login["fido2Credentials"] = keys }
            out["login"] = login
        } else if type == 2 {
            out["secureNote"] = ["type":0]
        } else if let section = sections[type] {
            guard let source = try object(item, section) else { throw fail(section + " is missing") }
            var next = Object()
            try copy(secretFields[section]!, from:source, to:&next)
            out[section] = next
        }
        return out
    }

    // MARK: Export

    // From a sync answer. Like Bitwarden's personal export it leaves out
    // organization items and the trash, and reports what it left out.
    static func export(sync: Object, key: VaultKey) throws -> VaultDocument {
        var document = VaultDocument(folders:[], items:[])
        document.folders = try sync.rows("folders").map { ["id":try $0.required("id"), "name":try key.text($0.str("name"))] }
        let known = Set(document.folders.map { $0.str("id") })
        func omit(_ reason: String) { document.omitted[reason, default:0] += 1 }
        for cipher in sync.rows("ciphers") {
            if cipher["deletedDate"] is String { omit("deleted"); continue }
            if !cipher.str("organizationId").isEmpty { omit("organization"); continue }
            if !(1...5).contains(cipher["type"] as? Int ?? 0) { omit("unsupported"); continue }
            do {
                let itemKey = cipher.str("key").isEmpty ? key : try VaultKey(key.decrypt(cipher.str("key")))
                var item = try convert(cipher, place:"item") { try itemKey.text($0) }
                item["id"] = cipher.str("id")
                if known.contains(cipher.str("folderId")) { item["folderId"] = cipher.str("folderId") }
                document.items.append(item)
            } catch { omit("unreadable") }
        }
        return document
    }

    static func json(_ document: VaultDocument) throws -> Data {
        try JSONSerialization.data(withJSONObject:["encrypted":false, "folders":document.folders, "items":document.items],
                                   options:[.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
    }

    static let csvHeader = ["folder","favorite","type","name","notes","fields","reprompt","login_uri","login_username","login_password","login_totp"]

    // CSV holds only logins and notes (as Bitwarden's does): `omitted` counts
    // the cards, identities and SSH keys, which need the JSON format.
    static func csv(_ document: VaultDocument) -> (data: Data, omitted: Int) {
        func cell(_ value: String) -> String {
            value.unicodeScalars.contains { [",", "\"", "\r", "\n"].contains($0) } || value.first == " " || value.last == " "
                ? "\"" + value.replacingOccurrences(of:"\"", with:"\"\"") + "\"" : value
        }
        let folders = Dictionary(document.folders.map { ($0.str("id"), $0.str("name")) }) { a, _ in a }
        var lines = [csvHeader.joined(separator:",")], omitted = 0
        for item in document.items {
            guard let type = item["type"] as? Int, type == 1 || type == 2 else { omitted += 1; continue }
            let login = item.obj("login")
            let row = [
                folders[item.str("folderId")] ?? "",
                item["favorite"] as? Bool == true ? "1" : "",
                type == 1 ? "login" : "note",
                item.str("name"), item.str("notes"),
                item.rows("fields").map { $0.str("name") + ": " + $0.str("value") }.joined(separator:"\n"),
                String(item["reprompt"] as? Int ?? 0),
                login.rows("uris").map { $0.str("uri") }.joined(separator:","),
                login.str("username"), login.str("password"), login.str("totp"),
            ]
            lines.append(row.map(cell).joined(separator:","))
        }
        return (Data((lines.joined(separator:"\n") + "\n").utf8), omitted)
    }

    // MARK: Import (parsing changes nothing; its summary is the dry run)

    static func parseJSON(_ data: Data) throws -> VaultDocument {
        func fail(_ problem: String) -> ImportError { ImportError(place:"file", problem:problem) }
        guard let root = try? data.object() else { throw fail("not a JSON object") }
        guard root["encrypted"] as? Bool != true else { throw fail("encrypted exports are not supported; export as unencrypted JSON") }
        guard let items = root["items"] as? [Any] else { throw fail("items list is missing") }
        var document = VaultDocument(folders:[], items:[])
        var known = Set<String>()
        if let folders = root["folders"], !(folders is NSNull) {
            guard let folders = folders as? [Object] else { throw fail("folders must be a list") }
            for (n, folder) in folders.enumerated() {
                let id = folder.str("id"), name = folder.str("name")
                guard !id.isEmpty, !name.isEmpty, known.insert(id).inserted else {
                    throw ImportError(place:"folder \(n + 1)", problem:"needs a name and a unique id")
                }
                document.folders.append(["id":id, "name":name])
            }
        }
        for (n, value) in items.enumerated() {
            let place = "item \(n + 1)"
            guard let source = value as? Object else { throw ImportError(place:place, problem:"not an object") }
            var item = try convert(source, place:place) { $0 }
            if !source.str("id").isEmpty { item["id"] = source.str("id") }
            if let folder = source["folderId"] as? String, !folder.isEmpty {
                guard known.contains(folder) else { throw ImportError(place:place, problem:"names a folder that is not in the file") }
                item["folderId"] = folder
            }
            document.items.append(item)
        }
        return document
    }

    // RFC 4180. Over unicode scalars: Swift treats CR LF as one Character.
    static func rows(_ text: String) throws -> [[String]] {
        var rows = [[String]](), row = [String](), cell = String.UnicodeScalarView()
        var quoted = false, closed = false
        var scalars = text.unicodeScalars[...]
        if scalars.first == "\u{FEFF}" { scalars = scalars.dropFirst() }
        func endCell() { row.append(String(cell)); cell = .init(); closed = false }
        func endRow() {
            endCell()
            if row != [""] { rows.append(row) }
            row = []
        }
        var i = scalars.startIndex
        while i < scalars.endIndex {
            let c = scalars[i], next = scalars.index(after:i)
            if quoted {
                if c == "\"" {
                    if next < scalars.endIndex && scalars[next] == "\"" { cell.append("\""); i = scalars.index(after:next); continue }
                    quoted = false; closed = true
                } else { cell.append(c) }
            } else if c == "," { endCell() }
            else if c == "\n" { endRow() }
            else if c == "\r" && next < scalars.endIndex && scalars[next] == "\n" {}
            else if closed { throw ImportError(place:"row \(rows.count + 1)", problem:"text after a closing quote") }
            else if c == "\"" && cell.isEmpty { quoted = true }
            else { cell.append(c) }
            i = next
        }
        guard !quoted else { throw ImportError(place:"row \(rows.count + 1)", problem:"a quote is never closed") }
        if !cell.isEmpty || !row.isEmpty || closed { endRow() }
        return rows
    }

    static func parseCSV(_ data: Data) throws -> VaultDocument {
        guard let text = String(data:data, encoding:.utf8) else { throw ImportError(place:"file", problem:"not UTF-8 text") }
        var table = try rows(text)
        guard !table.isEmpty else { throw ImportError(place:"file", problem:"empty") }
        let header = table.removeFirst()
        guard Set(header).count == header.count, ["type","name"].allSatisfy(header.contains) else {
            throw ImportError(place:"header", problem:"not a Bitwarden CSV export")
        }
        var document = VaultDocument(folders:[], items:[])
        var folders = [String: String]()
        for (n, row) in table.enumerated() {
            let place = "row \(n + 2)"
            guard row.count == header.count else { throw ImportError(place:place, problem:"wrong number of columns") }
            let cells = Dictionary(uniqueKeysWithValues:zip(header, row))
            func get(_ name: String) -> String { cells[name] ?? "" }
            guard let type = ["login":1, "note":2][get("type")] else { throw ImportError(place:place, problem:"type must be login or note") }
            guard ["", "0", "1"].contains(get("favorite")), ["", "0", "1"].contains(get("reprompt")) else {
                throw ImportError(place:place, problem:"favorite and reprompt must be 0 or 1")
            }
            var source: Object = ["type":type, "name":get("name"), "notes":get("notes"),
                                  "favorite":get("favorite") == "1", "reprompt":get("reprompt") == "1" ? 1 : 0]
            source["fields"] = get("fields").split(whereSeparator:\.isNewline).map { line -> Object in
                // The last ": " divides name from value, as Bitwarden's importer does.
                guard let cut = line.range(of:": ", options:.backwards) else { return ["type":0, "name":String(line)] }
                return ["type":0, "name":String(line[..<cut.lowerBound]), "value":String(line[cut.upperBound...])]
            }
            if type == 1 {
                let uris = get("login_uri").split(separator:",").map { ["uri":$0.trimmingCharacters(in:.whitespaces)] as Object }
                source["login"] = ["username":get("login_username"), "password":get("login_password"), "totp":get("login_totp"),
                                   "uris":uris.filter { !$0.str("uri").isEmpty }] as Object
            }
            var item = try convert(source, place:place) { $0 }
            let folder = get("folder")
            if !folder.isEmpty {
                if folders[folder] == nil {
                    let id = UUID().uuidString.lowercased()
                    folders[folder] = id
                    document.folders.append(["id":id, "name":folder])
                }
                item["folderId"] = folders[folder]
            }
            document.items.append(item)
        }
        return document
    }

    // The body for POST /ciphers/import: always new, personal items and folders.
    static func importRequest(_ document: VaultDocument, key: VaultKey, userId: String) throws -> Object {
        let index = Dictionary(document.folders.enumerated().map { ($0.element.str("id"), $0.offset) }) { a, _ in a }
        var relationships = [Object]()
        let ciphers = try document.items.enumerated().map { n, item -> Object in
            var cipher = try convert(item, place:"item \(n + 1)") { try key.encrypt(Data($0.utf8)) }
            var login = cipher.obj("login")
            let plain = item.obj("login").rows("uris")
            if !plain.isEmpty {
                login["uris"] = try login.rows("uris").enumerated().map { i, row -> Object in
                    var row = row
                    row["uriChecksum"] = try key.field(Data(plain[i].str("uri").utf8).digest.base64EncodedString())
                    return row
                }
                cipher["login"] = login
            }
            cipher["encryptedFor"] = userId
            if let folder = index[item.str("folderId")] { relationships.append(["key":n, "value":folder]) }
            return cipher
        }
        return ["folders":try document.folders.map { ["name":try key.encrypt(Data($0.str("name").utf8))] },
                "ciphers":ciphers, "folderRelationships":relationships]
    }
}
