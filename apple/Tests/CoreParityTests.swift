import CryptoKit
import Foundation

// Tests for PinStore, MultiAccount, Attachments, ImportExport, VaultHealth and
// OfflineQueue. From apple/ on a Mac, after ./argon.sh:
//   (cd .build/argon && xcrun clang -O2 -Iinclude -c src/{argon2,core,encoding,ref,thread,blake2/blake2b}.c)
//   xcrun swiftc -swift-version 5 -parse-as-library -import-objc-header .build/argon/include/argon2.h \
//     Core/*.swift Tests/CoreParityTests.swift .build/argon/*.o -o .build/parity && .build/parity
// WARD_VW=http://127.0.0.1:8099 also runs the live checks against a throwaway Vaultwarden.

private func expect(_ test: @autoclosure () throws -> Bool, _ what: String = "", line: Int = #line) throws {
    if try !test() { fatalError("Check failed at line \(line) \(what)") }
}
private func fails(_ body: () throws -> Void, line: Int = #line) -> Error {
    do { try body() } catch { return error }
    fatalError("Expected refusal at line \(line)")
}
private func scratch() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("ward-parity-" + UUID().uuidString)
    try FileManager.default.createDirectory(at:url, withIntermediateDirectories:true)
    return url
}
private func exists(_ url: URL) -> Bool { FileManager.default.fileExists(atPath:url.path) }
private let deviceKey = SymmetricKey(data:Data(repeating:3, count:32))
private let userKey = try! VaultKey(Data(repeating:7, count:64))
private func enc(_ text: String, _ key: VaultKey = userKey) throws -> String { try key.encrypt(Data(text.utf8)) }
private func body(of request: URLRequest) throws -> Data {
    if let data = request.httpBody { return data }
    guard let stream = request.httpBodyStream else { return Data() }
    stream.open()
    defer { stream.close() }
    var buffer = [UInt8](repeating:0, count:65536), out = Data()
    while true {
        let n = stream.read(&buffer, maxLength:buffer.count)
        guard n >= 0 else { throw Failure.network }
        if n == 0 { return out }
        out.append(contentsOf:buffer.prefix(n))
    }
}
// The file part of SendFile's multipart body.
private func part(_ multipart: Data) throws -> Data {
    guard let head = multipart.range(of:Data("\r\n\r\n".utf8)),
          let tail = multipart.range(of:Data("\r\n--".utf8), options:.backwards) else { throw Failure.invalid }
    return multipart.subdata(in:head.upperBound..<tail.lowerBound)
}
private func snapshot(_ account: UUID = UUID(), server: String = "https://one.example", email: String = "a@example.com") throws -> Snapshot {
    Snapshot(account:account, server:server, email:email, device:"d", protectedKey:"p",
             kdf:KDF(kdf:0, kdfIterations:600000, kdfMemory:nil, kdfParallelism:nil), passwordAt:Date(), tokens:"t", sync:Data("{}".utf8))
}

// MARK: PIN

private func pinTests() throws {
    let folder = try scratch()
    defer { try? FileManager.default.removeItem(at:folder) }
    let now = Date()
    try expect(PinStore.iterations == 600_000 && PinStore.maxFails == 5 && PinStore.passwordEveryDays == 14)
    func store(_ id: String = "acct") -> PinStore {
        PinStore(accountId:id, backing:FilePinBacking(folder:folder, key:deviceKey, accountId:id))
    }
    let file = folder.appendingPathComponent(FilePinBacking.filename)
    try expect(!store().isSet)
    try expect(fails { _ = try store().unlock("1234", passwordAt:now) } as? PinError == .notSet)
    try expect(fails { try store().set("", key:userKey) } as? PinError == .empty)
    // A record made by pin.js createRecord(…, persist: true): PIN "2468",
    // account "acct", vault key bytes 0…63. Synthetic.
    let salt = Data(base64Encoded:"sv8LLK7R02wfsv/hQ3HU8RDJeh0L6w1iz2Jrx1gFPjA=")!
    let derived = try PinStore.savedKDF.derive("2468", salt)
    try expect(derived.base64EncodedString() == "B9+FSI2LbU9cxGKxka/ZFow4giCPKiyXrB7bV2izcsM=")
    let webIv = Data(base64Encoded:"W4OL/538g+nu8k1C")!
    let webSealed = Data(base64Encoded:"E8STMeKJlOYVcYss8ymxzvv/8KRL53tvEIbji4aB1pdRSvkPVCYZlhYqNKE1P1joM3HUaBY61YOAAFedyQYMYA18+/BFB71aiVwpAVDOhNg=")!
    let web = try AES.GCM.open(AES.GCM.SealedBox(combined:webIv + webSealed), using:SymmetricKey(data:derived),
                               authenticating:Data("acct".utf8))
    try expect(web == Data((0..<64).map { UInt8($0) }))
    // The saved PIN uses it; the in-memory one stays on PBKDF2.
    try store().set("1234", key:userKey)
    try expect(store().isSet)
    try expect(store().backing.update { $0?.kdf } == .argon2id(iterations:3, memory:64, parallelism:4))
    try expect(store().unlock("1234", passwordAt:now).bytes == userKey.bytes)
    // Sealed on disk, and useless under another account's id.
    let sealed = try Data(contentsOf:file)
    try expect(sealed.range(of:userKey.bytes) == nil)
    _ = fails { _ = try store("other").unlock("1234", passwordAt:now) }

    var quick = store()
    try quick.set("9999", key:userKey)
    for remaining in [4, 3, 2, 1] {
        try expect(fails { _ = try quick.unlock("0000", passwordAt:now) } as? PinError == .wrong(remaining:remaining))
    }
    // A right PIN on the fifth try resets the count.
    try expect(quick.unlock("9999", passwordAt:now).bytes == userKey.bytes)
    for remaining in [4, 3, 2, 1] {
        try expect(fails { _ = try quick.unlock("0000", passwordAt:now) } as? PinError == .wrong(remaining:remaining))
    }
    try expect(fails { _ = try quick.unlock("0000", passwordAt:now) } as? PinError == .wiped)
    try expect(!quick.isSet && !exists(file))
    try expect(fails { _ = try quick.unlock("9999", passwordAt:now) } as? PinError == .notSet)

    try quick.set("9999", key:userKey)
    try expect(quick.unlock("9999", passwordAt:now.addingTimeInterval(-13 * 86400), now:now).bytes == userKey.bytes)
    for age in [15.0, -1.0] {
        try expect(fails { _ = try quick.unlock("9999", passwordAt:now.addingTimeInterval(-age * 86400), now:now) } as? PinError == .passwordDue)
    }
    quick.passwordDays = 30
    try expect(quick.unlock("9999", passwordAt:now.addingTimeInterval(-15 * 86400), now:now).bytes == userKey.bytes)
    try quick.clear()
    try expect(!quick.isSet)

    // Memory mode has no cadence and leaves nothing on disk.
    var session = PinStore(accountId:"acct", backing:MemoryPinBacking())
    session.rounds = 1000
    try session.set("pass phrase", key:userKey)
    try expect(session.unlock("pass phrase", passwordAt:.distantPast).bytes == userKey.bytes)
    try expect(session.backing.update { $0?.kdf } == .pbkdf2(iterations:1000))
    try expect(PinStore(accountId:"a", backing:MemoryPinBacking()).rounds == 600_000)
    try expect(!exists(file))

    let suite = "ward.parity." + UUID().uuidString
    let defaults = UserDefaults(suiteName:suite)!
    defer { defaults.removePersistentDomain(forName:suite) }
    let prefs = LockPreferences(defaults:defaults)
    try expect(prefs.timeoutMinutes == 30 && prefs.lockOnBackground && prefs.passwordEveryDays == 14)
    prefs.timeoutMinutes = 5
    prefs.lockOnBackground = false
    prefs.passwordEveryDays = 7
    try expect(prefs.timeoutMinutes == 5 && !prefs.lockOnBackground && prefs.passwordEveryDays == 7)
    try expect(prefs.expired(since:now.addingTimeInterval(-300), now:now) && !prefs.expired(since:now.addingTimeInterval(-299), now:now))
    prefs.timeoutMinutes = 0
    try expect(!prefs.expired(since:.distantPast))
    prefs.timeoutMinutes = 17
    try expect(prefs.timeoutMinutes == 30)
    print("PinStore ok")
}

// MARK: Accounts

private func accountTests() throws {
    let root = try scratch()
    defer { try? FileManager.default.removeItem(at:root) }
    let base = Storage(folder:root, key:deviceKey, readBiometric:{ (_: UUID) in Data() }, enroll:{ _, _ in })
    let registry = AccountRegistry(base)
    try expect(registry.accounts().isEmpty && registry.active() == nil)

    // The vault the app already has stays where it is.
    var first = try snapshot()
    try base.commit(&first, replacing:nil)
    let a = try registry.adopt(first, label:"Home")
    try expect(a.directory.isEmpty && registry.storage(a, from:base).read()?.account == first.account)
    let b = try registry.add(server:"two.example/", email:" B@Example.com ", label:"Work")
    let c = try registry.add(server:"https://one.example", email:"c@example.com")
    try expect(b.server == "https://two.example" && b.email == "b@example.com" && c.label == "c@example.com")
    try expect(registry.add(server:"HTTPS://two.example", email:"b@example.com").id == b.id)
    try expect(registry.accounts().map(\.id) == [a.id, b.id, c.id] && registry.active()?.id == a.id)
    _ = fails { _ = try registry.add(server:"http://bad.example", email:"x@example.com") }

    var second = try snapshot(server:b.server, email:b.email)
    try registry.storage(b, from:base).commit(&second, replacing:nil)
    try expect(registry.storage(b, from:base).read()?.account == second.account)
    try expect(registry.storage(a, from:base).read()?.account == first.account)
    try expect(registry.storage(c, from:base).read() == nil)
    try registry.select(b.id)
    try registry.rename(c.id, to:"Third")
    try registry.move(c.id, to:0)
    try expect(registry.accounts().map(\.label) == ["Third", "Home", "Work"] && registry.active()?.id == b.id)
    _ = fails { try registry.select(UUID()) }

    let suite = "ward.parity." + UUID().uuidString
    let defaults = UserDefaults(suiteName:suite)!
    defer { defaults.removePersistentDomain(forName:suite) }
    for profile in [a, b] {
        LockPreferences(defaults:defaults, prefix:profile.namespace).timeoutMinutes = 5
        let pin = PinStore(accountId:profile.accountId,
                           backing:FilePinBacking(folder:registry.folder(profile), key:deviceKey, accountId:profile.accountId))
        try pin.set("1", key:userKey)
        try OfflineQueue(folder:registry.folder(profile), key:deviceKey, accountId:profile.accountId)
            .add(.delete, UUID().uuidString, revision:"r1")
    }
    var forgotten = [UUID]()
    try registry.signOut(b.id, from:base, defaults:defaults) { forgotten.append($0) }
    try expect(forgotten == [second.account] && !exists(registry.folder(b)))
    try expect(defaults.object(forKey:b.namespace + "lockTimeout") == nil && defaults.object(forKey:a.namespace + "lockTimeout") != nil)
    try expect(registry.accounts().map(\.id) == [c.id, a.id] && registry.active()?.id == a.id)
    try expect(registry.storage(a, from:base).read()?.account == first.account && exists(root.appendingPathComponent("ward.pin")))

    // Signing out the root account leaves the registry and the others.
    try registry.signOut(a.id, from:base) { forgotten.append($0) }
    try expect(forgotten == [second.account, first.account])
    for name in ["ward.cache", "ward.pin", "ward.queue"] { try expect(!exists(root.appendingPathComponent(name)), name) }
    try expect(registry.accounts().map(\.id) == [c.id] && registry.active()?.id == c.id && exists(registry.folder(c)))
    try registry.signOut(c.id, from:base) { _ in }
    try expect(registry.accounts().isEmpty && registry.active() == nil)
    print("MultiAccount ok")
}

// MARK: Attachments

private let itemId = "11111111-1111-1111-1111-111111111111"

private func attachmentTests() async throws {
    let folder = try scratch()
    defer { try? FileManager.default.removeItem(at:folder) }
    // An item with its own key, as current servers make them.
    let itemKey = try VaultKey(Data.random(64))
    var raw: Object = ["id":itemId, "type":1, "key":try userKey.encrypt(itemKey.bytes), "name":try enc("Item", itemKey), "login":Object()]
    let plain = try Data.random(3 * 256 * 1024 + 17)
    let source = folder.appendingPathComponent("report.pdf")
    try plain.write(to:source)

    var stored = Data(), meta = Object(), log = [String](), failUpload = false
    let server = try Server("vault.example") { request in
        let path = request.url!.path.replacingOccurrences(of:"/api/ciphers/" + itemId, with:"")
        log.append(request.httpMethod! + " " + path)
        switch (request.httpMethod!, path) {
        case ("POST", "/attachment/v2"):
            meta = try body(of:request).object()
            return (200, ["attachmentId":"abc123", "fileUploadType":0])
        case ("POST", "/attachment/abc123"):
            if failUpload { throw Failure.network }
            stored = try part(body(of:request))
            return (200, [:])
        case ("GET", ""): return (200, raw)
        case ("GET", "/attachment/abc123"):
            return (200, ["id":"abc123", "url":"https://vault.example/attachments/\(itemId)/abc123?token=x", "key":meta.str("key")])
        case ("DELETE", "/attachment/abc123"): return (200, [:])
        default: return (404, [:])
        }
    }
    var client = Attachments(server:server)
    client.fetch = { url in
        try expect(url.host == "vault.example")
        let file = folder.appendingPathComponent(UUID().uuidString)
        try stored.write(to:file)
        return (200, file)
    }
    // Self-hosted servers pin downloads to server.origin + /attachments/<cipher>/<attachment>; cloud allows Bitwarden blob hosts.
    if case .address? = fails { _ = try Attachments.downloadURL(server:server, link:"https://files.example/t/abc123?token=x", cipher:itemId, attachment:"abc123") } as? Failure {} else { try expect(false) }
    let pinned = try Attachments.downloadURL(server:server, link:"http://wrong.example/attachments/\(itemId)/abc123?jwt=1", cipher:itemId, attachment:"abc123")
    try expect(pinned.absoluteString == "https://vault.example/attachments/\(itemId)/abc123?jwt=1")
    let cloud = try Server("https://vault.bitwarden.com")
    let cloudUrl = try Attachments.downloadURL(server:cloud, link:"https://bitwarden.blob.core.windows.net/attachments/a", cipher:itemId, attachment:"abc123")
    try expect(cloudUrl.host == "bitwarden.blob.core.windows.net")
    if case .address? = fails { _ = try Attachments.downloadURL(server:cloud, link:"https://evil.example/a", cipher:itemId, attachment:"abc123") } as? Failure {} else { try expect(false) }
    var tokens = try ["access_token":"t", "refresh_token":"r"].json()
    let item = try Item(raw, user:userKey, orgs:[:])
    _ = try await client.upload(SendFile(url:source), to:item, tokens:&tokens)
    let fileKey = try VaultKey(itemKey.decrypt(meta.str("key")))
    try expect(itemKey.text(meta.str("fileName")) == "report.pdf" && meta["fileSize"] as? Int == stored.count)
    try expect(stored.first == 2 && stored.range(of:plain.prefix(32)) == nil)

    raw["attachments"] = [["id":"abc123", "fileName":meta.str("fileName"), "key":meta.str("key"), "size":String(stored.count), "sizeName":"768 KB"]]
    let attached = try Item(raw, user:userKey, orgs:[:])
    try expect(Attachments.list(attached) == [AttachmentInfo(id:"abc123", fileName:"report.pdf", sizeName:"768 KB", size:Int64(stored.count))])
    let out = folder.appendingPathComponent("out.pdf")
    try await client.download("abc123", of:attached, to:out, tokens:&tokens)
    try expect(Data(contentsOf:out) == plain)

    // Any changed byte, anywhere, and nothing is written.
    for position in [1, 20, stored.count - 1] {
        var damaged = stored
        damaged[position] ^= 1
        let bad = folder.appendingPathComponent("bad"), target = folder.appendingPathComponent("never")
        try damaged.write(to:bad)
        try expect(fails { try Attachments.decrypt(bad, to:target, key:fileKey) } as? Failure != nil && !exists(target))
    }
    try expect(!(try FileManager.default.contentsOfDirectory(atPath:folder.path)).contains { $0.hasSuffix(".part") })
    log = []
    try await client.delete("abc123", of:attached, tokens:&tokens)
    try expect(log == ["DELETE /attachment/abc123"])
    // A failed upload takes its empty entry away again.
    failUpload = true
    log = []
    do { _ = try await client.upload(SendFile(url:source), to:item, tokens:&tokens); fatalError("uploaded") } catch Failure.network {}
    try expect(log == ["POST /attachment/v2", "POST /attachment/abc123", "DELETE /attachment/abc123"])
    var readOnly = raw
    readOnly["edit"] = false
    do { try await client.delete("abc123", of:Item(readOnly, user:userKey, orgs:[:]), tokens:&tokens); fatalError("deleted") }
    catch Failure.unsupported {}
    print("Attachments ok")
}

// MARK: Import and export

private func sample() -> VaultDocument {
    VaultDocument(folders:[["id":"f1", "name":"Work, \"main\""]], items:[
        ["id":"1", "type":1, "name":"Site", "notes":"line one\nline two, \"quoted\"", "favorite":true, "reprompt":1, "folderId":"f1",
         "fields":[["name":"pin", "value":"a: b", "type":1], ["name":"on", "value":"true", "type":2]],
         "passwordHistory":[["password":"old", "lastUsedDate":"2026-01-01T00:00:00.000Z"]],
         "login":["username":"user@example.com", "password":" p,a\"ss\r\nword ", "totp":"JBSWY3DPEHPK3PXP",
                  "uris":[["uri":"https://example.com/login", "match":1], ["uri":"androidapp://org.example", "match":5]],
                  "fido2Credentials":[["credentialId":"abc", "keyValue":"k", "rpId":"example.com", "counter":"0",
                                       "creationDate":"2026-01-01T00:00:00.000Z"]]] as Object],
        ["id":"2", "type":2, "name":"Note é 🔐", "notes":"text", "favorite":false, "reprompt":0, "secureNote":["type":0]],
        ["id":"3", "type":3, "name":"Card", "favorite":false, "reprompt":0,
         "card":["cardholderName":"A B", "brand":"Visa", "number":"4111111111111111", "expMonth":"4", "expYear":"2030", "code":"123"]],
        ["id":"4", "type":4, "name":"Me", "favorite":false, "reprompt":0,
         "identity":["firstName":"A", "lastName":"B", "email":"a@example.com", "ssn":"000-00-0000"]],
        ["id":"5", "type":5, "name":"Key", "favorite":false, "reprompt":0,
         "sshKey":["privateKey":"-----BEGIN KEY-----\nAAAA\n-----END KEY-----", "publicKey":"ssh-ed25519 AAAA", "keyFingerprint":"SHA256:x"]],
    ])
}
private func canonical(_ document: VaultDocument, keepIds: Bool = true) throws -> Data {
    let folders = Dictionary(document.folders.map { ($0.str("id"), $0.str("name")) }) { a, _ in a }
    var items = document.items
    for i in items.indices {
        if let id = items[i]["folderId"] as? String { items[i]["folderId"] = folders[id] }
        if !keepIds { items[i].removeValue(forKey:"id") }
    }
    return try JSONSerialization.data(withJSONObject:items, options:.sortedKeys)
}
// What a server would sync after accepting an import request.
private func synced(_ request: Object) -> Object {
    let folders = request.rows("folders").enumerated().map { ["id":"folder-\($0.offset)", "name":$0.element.str("name")] }
    var ciphers = request.rows("ciphers")
    for relation in request.rows("folderRelationships") {
        ciphers[relation["key"] as! Int]["folderId"] = folders[relation["value"] as! Int]["id"]
    }
    return ["folders":folders, "ciphers":ciphers]
}

private func transferTests() throws {
    let original = sample()
    try expect(original.summary == VaultDocument.Summary(logins:1, notes:1, cards:1, identities:1, sshKeys:1, folders:1,
                                                        favorites:1, customFields:2, uris:2, passkeys:1))
    let json = try VaultTransfer.json(original)
    let parsed = try VaultTransfer.parseJSON(json)
    try expect(parsed.summary == original.summary && canonical(parsed) == canonical(original))

    // Encrypt for import, then export what the server would hold.
    let request = try VaultTransfer.importRequest(parsed, key:userKey, userId:"u")
    let wire = String(decoding:try request.json(), as:UTF8.self)
    for secret in ["user@example.com", "4111111111111111", "JBSWY3DP", "line one", "BEGIN KEY", "Work", "000-00"] {
        try expect(!wire.contains(secret), secret)
    }
    var sync = synced(request)
    var again = try VaultTransfer.export(sync:sync, key:userKey)
    try expect(again.omitted.isEmpty && canonical(again, keepIds:false) == canonical(original, keepIds:false))
    var rows = sync.rows("ciphers")
    var org = rows[1], gone = rows[2], broken = rows[3]
    org["organizationId"] = "o"
    gone["deletedDate"] = "2026-01-01T00:00:00Z"
    broken["name"] = "2.bad|bad|bad"
    rows += [org, gone, broken]
    sync["ciphers"] = rows
    again = try VaultTransfer.export(sync:sync, key:userKey)
    try expect(again.omitted == ["organization":1, "deleted":1, "unreadable":1] && again.items.count == 5)

    let (csv, omitted) = VaultTransfer.csv(original)
    try expect(omitted == 3 && String(decoding:csv, as:UTF8.self).hasPrefix(VaultTransfer.csvHeader.joined(separator:",") + "\n"))
    let table = try VaultTransfer.parseCSV(csv)
    try expect(table.summary == VaultDocument.Summary(logins:1, notes:1, folders:1, favorites:1, customFields:2, uris:2))
    let login = table.items[0].obj("login"), wanted = original.items[0].obj("login")
    for name in ["username", "password", "totp"] { try expect(login.str(name) == wanted.str(name), name) }
    try expect(table.items[0].str("notes") == original.items[0].str("notes") && table.folders[0].str("name") == "Work, \"main\"")
    // As in Bitwarden's importer, the last ": " divides a field's name from its value.
    try expect(table.items[0].rows("fields").map { $0.str("name") } == ["pin: a", "on"])
    try expect(table.items[0].rows("fields").map { $0.str("value") } == ["b", "true"])
    // CSV in, CSV out, unchanged. CR LF and a byte order mark are accepted.
    try expect(VaultTransfer.csv(table).data == csv)
    let windows = "\u{FEFF}type,name,login_uri\r\nlogin,A,\"a.example,b.example\"\r\n\r\n"
    try expect(VaultTransfer.parseCSV(Data(windows.utf8)).items[0].obj("login").rows("uris").count == 2)

    func refuse(_ text: String, csv: Bool = false, place: String) throws {
        let error = fails { _ = try csv ? VaultTransfer.parseCSV(Data(text.utf8)) : VaultTransfer.parseJSON(Data(text.utf8)) }
        try expect((error as? ImportError)?.place == place, "\(error)")
        try expect(!String(describing:error).contains("hunter2"))
    }
    try refuse("[]", place:"file")
    try refuse(#"{"encrypted":true,"items":[]}"#, place:"file")
    try refuse(#"{"folders":[]}"#, place:"file")
    let ok = #"{"type":1,"name":"a"}"#
    for bad in [#"{"type":9,"name":"a"}"#, #"{"type":true,"name":"a"}"#, #"{"type":1}"#, #"{"type":1,"name":"a","favorite":"yes"}"#,
                #"{"type":1,"name":"a","folderId":"nope"}"#, #"{"type":3,"name":"a"}"#, #"{"type":1,"name":"a","login":{"password":7}}"#,
                #"{"type":1,"name":"a","login":{"password":"hunter2","uris":[{"uri":"x","match":9}]}}"#] {
        try refuse("{\"items\":[\(ok),\(bad)]}", place:"item 2")
    }
    try refuse("a,b\n1,2\n", csv:true, place:"header")
    try refuse("type,name\ncard,x\n", csv:true, place:"row 2")
    try refuse("type,name\nlogin,x,hunter2\n", csv:true, place:"row 2")
    try refuse("type,name\nlogin,\"hunter2\n", csv:true, place:"row 2")
    print("ImportExport ok")
}

// MARK: Health

private func login(_ id: String, _ name: String, password: String, totp: String = "", uri: String = "https://example.com",
                   username: String = "someone", extra: Object = [:]) throws -> Item {
    var fields: Object = ["username":try enc(username), "uris":[["uri":try enc(uri)]]]
    if !password.isEmpty { fields["password"] = try enc(password) }
    if !totp.isEmpty { fields["totp"] = try enc(totp) }
    var raw: Object = ["id":"00000000-0000-0000-0000-0000000000" + id, "type":1, "name":try enc(name), "login":fields]
    raw.merge(extra) { _, new in new }
    return try Item(raw, user:userKey, orgs:[:])
}

private func healthTests() throws {
    for (password, reason) in [("password123", VaultHealth.Weakness.common), ("Ab1!x", .short), ("aaaaaaaaaaaaaaaa", .predictable),
                               ("abcdefgh12345678", .predictable), ("kqzvhtrm", .predictable)] {
        try expect(VaultHealth.weakness(password) == reason, password)
    }
    try expect(VaultHealth.weakness("Password123!") == .common && VaultHealth.weakness("p@ssword") == .common)
    try expect(MatchRules(blocked:["example.com"]).blocks("www.example.com.") && !MatchRules(blocked:["example.com"]).blocks("badexample.com"))
    let older = try JSONDecoder().decode(VaultSettings.self, from:Data(#"{"blockedDomains":["bank.example"],"lockTimeout":300}"#.utf8))
    try expect(older.blockedDomains == ["bank.example"] && older.lockTimeout == .fiveMinutes && older.lockOnBackground)
    try expect(VaultHealth.weakness("marjorie!2026", username:"marjorie@example.com") == .containsUsername)
    try expect(VaultHealth.weakness("T7#qv9!Lm2zR") == nil && VaultHealth.weakness("correct horse battery staple") == nil)

    let strong = "T7#qv9!Lm2zR"
    let report = VaultHealth.analyze([
        try login("01", "Zeta", password:strong, totp:"JBSWY3DPEHPK3PXP"),
        try login("02", "Alpha", password:strong, uri:"HTTP://old.example"),
        try login("03", "Beta", password:"password"),
        try login("04", "Gamma", password:"password"),
        try login("05", "Delta", password:"password", totp:"x"),
        try login("06", "Empty", password:""),
        try login("07", "Archived", password:"password", extra:["archivedDate":"2026-01-01"]),
        try login("08", "Hidden", password:"password", extra:["viewPassword":false]),
    ])
    try expect(report.checked == 6)
    try expect(report.reused.map { $0.map(\.name) } == [["Beta","Delta","Gamma"], ["Alpha","Zeta"]])
    try expect(report.weak.map(\.entry.name) == ["Beta","Delta","Gamma"] && report.weak[0].reason == .common)
    try expect(report.insecure.map(\.name) == ["Alpha"])
    try expect(report.missingTwoFactor.map(\.name) == ["Alpha","Beta","Gamma"])
    try expect(report.findings.map(\.kind) == report.findings.map(\.kind).sorted() && report.count(.reused) == 5)
    try expect(Set(report.findings.map(\.id)).count == report.findings.count)
    try expect(!String(describing:report).contains(strong))
    print("VaultHealth ok")
}

// MARK: Offline queue

// A small stand-in that keeps revisions the way Vaultwarden does.
private final class FakeVault {
    var ciphers = [String: Object]()
    var writes = [String]()
    var offline = false, loseNextAnswer = false, clock = 0
    var refuse: (Int, Object)?

    func put(_ id: String, _ cipher: Object) -> Object {
        clock += 1
        var next = cipher
        next["id"] = id
        next["revisionDate"] = "r\(clock)"
        ciphers[id] = next
        return next
    }
    func transport(_ request: URLRequest) throws -> (Int, Object) {
        if offline { throw Failure.network }
        let method = request.httpMethod!, parts = Array(request.url!.pathComponents.dropFirst(2))
        let payload = (try? body(of:request).object()) ?? [:]
        if method != "GET" {
            writes.append(method + " " + parts.dropFirst().joined(separator:"/"))
            if let refuse { self.refuse = nil; return refuse }
        }
        func answer(_ result: (Int, Object)) throws -> (Int, Object) {
            if loseNextAnswer { loseNextAnswer = false; throw Failure.network }
            return result
        }
        if parts.count == 1 {
            if method == "GET" { return (200, ["data":Array(ciphers.values)]) }
            return try answer((200, put(UUID().uuidString.lowercased(), payload)))
        }
        let id = parts[1]
        guard var cipher = ciphers[id] else { return (400, ["message":"Cipher doesn't exist"]) }
        if method == "GET" { return (200, cipher) }
        switch parts.count > 2 ? parts[2] : "" {
        case "delete": cipher["deletedDate"] = "now"; _ = put(id, cipher); return (200, [:])
        case "restore": cipher["deletedDate"] = nil
        case "archive": cipher["archivedDate"] = "now"
        case "unarchive": cipher["archivedDate"] = nil
        case "partial":
            cipher["favorite"] = payload["favorite"]
            cipher["folderId"] = payload["folderId"]
        default:
            guard payload.str("lastKnownRevisionDate") == cipher.str("revisionDate") else { return (409, [:]) }
            cipher = payload
        }
        return try answer((200, put(id, cipher)))
    }
}

private func queueTests() async throws {
    let folder = try scratch()
    defer { try? FileManager.default.removeItem(at:folder) }
    let queue = OfflineQueue(folder:folder, key:deviceKey, accountId:"acct")
    let fake = FakeVault()
    let server = try Server("vault.example") { try fake.transport($0) }
    var tokens = try ["access_token":"t", "refresh_token":"r"].json()
    let a = UUID().uuidString.lowercased(), b = UUID().uuidString.lowercased()
    let first = fake.put(a, ["name":try enc("A"), "folderId":"f1", "favorite":false])
    let second = fake.put(b, ["name":try enc("B")])
    let ra = first.str("revisionDate"), rb = second.str("revisionDate")
    _ = fails { try queue.add(.delete, a, revision:nil) }
    _ = fails { try queue.update(a, body:["name":"x"]) }

    // Every kind, in order, on an existing item and on one made offline.
    let local = try queue.create(["name":try enc("offline secret name"), "lastKnownRevisionDate":NSNull()])
    try queue.add(.favorite, local, revision:nil, favorite:true)
    try queue.update(a, body:["name":try enc("A2"), "folderId":"f1", "lastKnownRevisionDate":ra])
    for kind in [Mutation.Kind.archive, .unarchive, .delete, .restore] { try queue.add(kind, a, revision:ra) }
    try queue.add(.favorite, a, revision:ra, favorite:true)
    let file = folder.appendingPathComponent(OfflineQueue.filename)
    let disk = try Data(contentsOf:file)
    for plain in [a, "revision", "archive"] { try expect(disk.range(of:Data(plain.utf8)) == nil, plain) }
    _ = fails { _ = try OfflineQueue(folder:folder, key:deviceKey, accountId:"other").pending() }
    try expect(queue.pending().count == 8)

    fake.offline = true
    var report = try await queue.replay(server, tokens:&tokens)
    try expect(report.offline && report.applied.isEmpty && queue.pending().count == 8)
    fake.offline = false
    let order = try queue.pending().map(\.id)
    report = try await queue.replay(server, tokens:&tokens)
    try expect(report.applied == order && report.stopped.isEmpty && queue.pending().isEmpty)
    let made = report.created[local]!
    // The connection drops before the sync: an edit under the local id still goes to the item the server made.
    try queue.add(.favorite, local, revision:"local", favorite:false)
    try expect(queue.pending().map(\.cipher) == [made] && queue.pending()[0].revision == fake.ciphers[made]!.str("revisionDate"))
    try queue.discard(queue.pending()[0].id)
    try queue.synced()
    try expect(!exists(file))
    try expect(fake.writes == ["POST ", "PUT \(made)/partial", "PUT \(a)", "PUT \(a)/archive", "PUT \(a)/unarchive",
                               "PUT \(a)/delete", "PUT \(a)/restore", "PUT \(a)/partial"])
    try expect(userKey.text(fake.ciphers[a]!.str("name")) == "A2" && fake.ciphers[a]!.str("folderId") == "f1")

    // The server moved on: nothing of that item is written, others carry on.
    let theirs = fake.put(b, ["name":try enc("theirs")])
    try queue.update(b, body:["name":try enc("mine"), "lastKnownRevisionDate":rb])
    try queue.add(.delete, b, revision:rb)
    try queue.add(.archive, a, revision:fake.ciphers[a]!.str("revisionDate"))
    fake.writes = []
    report = try await queue.replay(server, tokens:&tokens)
    try expect(report.applied.count == 1 && report.stopped.map(\.problem) == [.changed])
    try expect(fake.writes == ["PUT \(a)/archive"] && userKey.text(fake.ciphers[b]!.str("name")) == "theirs")
    try expect(queue.pending().map(\.problem) == [.changed, nil])
    report = try await queue.replay(server, tokens:&tokens)
    try expect(report.applied.isEmpty && report.stopped.isEmpty)
    // Keep mine.
    try queue.retry(queue.pending()[0].id, onto:theirs.str("revisionDate"))
    report = try await queue.replay(server, tokens:&tokens)
    try expect(report.applied.count == 2 && userKey.text(fake.ciphers[b]!.str("name")) == "mine")

    // A step that was already done elsewhere doesn't move a later edit onto
    // their copy; "keep mine" carries to the item's later changes too.
    let base = fake.ciphers[b]!.str("revisionDate")
    var elsewhere = fake.ciphers[b]!
    elsewhere["favorite"] = true
    elsewhere["name"] = try enc("edited elsewhere")
    let moved = fake.put(b, elsewhere).str("revisionDate")
    try queue.add(.favorite, b, revision:base, favorite:true)
    try queue.update(b, body:["name":try enc("offline edit"), "favorite":true, "lastKnownRevisionDate":base])
    try queue.add(.archive, b, revision:base)
    fake.writes = []
    report = try await queue.replay(server, tokens:&tokens)
    try expect(report.applied.count == 1 && report.stopped.map(\.kind) == [.update] && fake.writes.isEmpty)
    try queue.retry(report.stopped[0].id, onto:moved)
    report = try await queue.replay(server, tokens:&tokens)
    try expect(report.applied.count == 2 && report.stopped.isEmpty && queue.pending().isEmpty)
    fake.ciphers[b]!["archivedDate"] = nil

    // A 409 in the write itself, and Vaultwarden's 400 as safeReason leaves it.
    for refusal in [(409, Object()), (400, ["message":"The client copy of this cipher is out of date. Resync the client and try again.",
                                            "errorModel":["message":"The client copy of this cipher is out of date. Resync the client and try again."]])] {
        fake.refuse = refusal
        try queue.update(b, body:["name":try enc("again"), "lastKnownRevisionDate":fake.ciphers[b]!.str("revisionDate")])
        report = try await queue.replay(server, tokens:&tokens)
        try expect(report.stopped.map(\.problem) == [.changed], "\(refusal.0)")
        try queue.discard(report.stopped[0].id)
    }
    fake.refuse = (400, ["message":"Invalid folder"])
    try queue.add(.archive, b, revision:fake.ciphers[b]!.str("revisionDate"))
    report = try await queue.replay(server, tokens:&tokens)
    try expect(report.stopped.map(\.problem) == [.rejected])
    try queue.discard(report.stopped[0].id)
    fake.refuse = (503, [:])
    try queue.add(.archive, b, revision:fake.ciphers[b]!.str("revisionDate"))
    report = try await queue.replay(server, tokens:&tokens)
    try expect(report.offline && queue.pending().first?.problem == nil)
    try queue.wipe()

    // Gone from the server: an edit is a conflict, a delete is already done.
    let ghost = UUID().uuidString.lowercased()
    try queue.add(.favorite, ghost, revision:"r1", favorite:true)
    try queue.add(.delete, UUID().uuidString.lowercased(), revision:"r1")
    report = try await queue.replay(server, tokens:&tokens)
    try expect(report.stopped.map(\.problem) == [.missing] && report.applied.count == 1)
    try queue.wipe()

    // The answer to a create is lost: the retry finds it and sends nothing twice.
    let count = fake.ciphers.count
    _ = try queue.create(["name":try enc("once")])
    fake.loseNextAnswer = true
    report = try await queue.replay(server, tokens:&tokens)
    try expect(report.offline && queue.pending().count == 1)
    fake.writes = []
    report = try await queue.replay(server, tokens:&tokens)
    try expect(report.applied.count == 1 && fake.writes.isEmpty && fake.ciphers.count == count + 1)

    // "Keep theirs" drops the item's later edits too: each carries the whole item, the discarded change included.
    try queue.update(b, body:["name":try enc("one"), "lastKnownRevisionDate":"r1"])
    try queue.update(b, body:["name":try enc("two"), "lastKnownRevisionDate":"r1"])
    try queue.add(.archive, a, revision:"r1")
    try queue.discard(queue.pending()[0].id)
    try expect(queue.pending().map(\.cipher) == [a])
    try queue.wipe()

    // Discarding an unsent create takes its later changes with it.
    let dropped = try queue.create(["name":try enc("never")])
    try queue.add(.delete, dropped, revision:nil)
    try queue.discard(queue.pending()[0].id)
    try expect(queue.pending().isEmpty)

    // Signed out while replaying: the queue stays wiped.
    try queue.add(.archive, a, revision:fake.ciphers[a]!.str("revisionDate"))
    try queue.add(.favorite, a, revision:fake.ciphers[a]!.str("revisionDate"), favorite:false)
    try queue.add(.unarchive, a, revision:fake.ciphers[a]!.str("revisionDate"))
    let signingOut = try Server("vault.example") { request in
        let answer = try fake.transport(request)
        if request.httpMethod == "PUT" { try queue.wipe() }
        return answer
    }
    fake.writes = []
    report = try await queue.replay(signingOut, tokens:&tokens)
    try expect(fake.writes.count <= 1 && !exists(file))
    // Signed out entirely (folder gone): nothing brings it back.
    try FileManager.default.removeItem(at:folder)
    _ = fails { try queue.add(.delete, a, revision:"r1") }
    try expect(!exists(folder))
    print("OfflineQueue ok")
}

// MARK: Live checks against a throwaway Vaultwarden

private func live(_ base: URL) async throws {
    func local(_ url: URL) -> URL {
        var parts = URLComponents(url:url, resolvingAgainstBaseURL:false)!
        parts.scheme = base.scheme
        parts.host = base.host
        parts.port = base.port
        return parts.url!
    }
    func raw(_ request: URLRequest) async throws -> (Int, Data) {
        var request = request
        request.url = local(request.url!)
        if let stream = request.httpBodyStream {
            request.httpBodyStream = nil
            var data = Data(), buffer = [UInt8](repeating:0, count:65536)
            stream.open()
            while case let n = stream.read(&buffer, maxLength:buffer.count), n > 0 { data.append(contentsOf:buffer.prefix(n)) }
            stream.close()
            request.httpBody = data
        }
        let (data, response) = try await URLSession.shared.data(for:request)
        return ((response as! HTTPURLResponse).statusCode, data)
    }
    let server = try Server("vault.test") { request in
        let (status, data) = try await raw(request)
        return (status, (try? data.object()) ?? [:])
    }

    // A fresh synthetic account.
    let email = "parity-\(UUID().uuidString.lowercased())@example.com", password = "synthetic master password"
    let kdf = KDF(kdf:0, kdfIterations:600000, kdfMemory:nil, kdfParallelism:nil)
    let master = try kdf.derive(password, email:email)
    let account = try VaultKey(Data.random(64))
    func post(_ path: String, _ object: Object) async throws -> (Int, Data) {
        var request = URLRequest(url:URL(string:server.identity + path)!)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField:"Content-Type")
        request.httpBody = try object.json()
        return try await raw(request)
    }
    let (sent, token) = try await post("/accounts/register/send-verification-email", ["email":email, "name":"parity"])
    try expect(sent == 200, "verification \(sent)")
    let (made, _) = try await post("/accounts/register/finish", [
        "email":email, "emailVerificationToken":String(decoding:token, as:UTF8.self),
        "masterPasswordHash":try KDF.pbkdf(master, Data(password.utf8), 1).base64EncodedString(),
        "kdf":0, "kdfIterations":600000, "userSymmetricKey":try VaultKey(master:master).encrypt(account.bytes)])
    try expect(made == 200, "register \(made)")
    let session = try await Login(server:server, email:email, password:password, previous:nil)
    guard let (state, key) = try await session.finish() else { fatalError("two-step on a new account") }
    var tokens = try key.decrypt(state.tokens)
    var vault = try Vault(state, key)
    let userId = try state.sync.object().obj("profile").required("id")

    // Import, then export the same things back.
    let original = sample()
    _ = try await server.request("/ciphers/import", tokens:&tokens, method:"POST",
                                 body:VaultTransfer.importRequest(original, key:key, userId:userId))
    var sync = try await server.request("/sync", tokens:&tokens)
    let exported = try VaultTransfer.export(sync:sync, key:key)
    try expect(exported.omitted.isEmpty, "\(exported.omitted)")
    try expect(exported.summary == original.summary, "\(exported.summary)")
    func names(_ d: VaultDocument) -> [String] { d.items.map { $0.str("name") }.sorted() }
    try expect(names(exported) == names(original))
    for item in original.items {
        let back = exported.items.first { $0.str("name") == item.str("name") }!
        var wanted = VaultDocument(folders:original.folders, items:[item]), got = VaultDocument(folders:exported.folders, items:[back])
        // Servers round or restamp history dates.
        for i in 0..<1 { wanted.items[i].removeValue(forKey:"passwordHistory"); got.items[i].removeValue(forKey:"passwordHistory") }
        let same = try canonical(got, keepIds:false) == canonical(wanted, keepIds:false)
        try expect(same, item.str("name") + " " + String(decoding:try canonical(got, keepIds:false), as:UTF8.self))
    }
    print("live import/export ok")

    // Attachments.
    try await vault.fetch(server)
    tokens = try key.decrypt(vault.state.tokens)
    let folder = try scratch()
    defer { try? FileManager.default.removeItem(at:folder) }
    let source = folder.appendingPathComponent("live.bin"), out = folder.appendingPathComponent("out.bin")
    let plain = try Data.random(2 * 1024 * 1024 + 5)
    try plain.write(to:source)
    var client = Attachments(server:server)
    client.fetch = { url in
        let (status, data) = try await raw(URLRequest(url:url))
        let file = folder.appendingPathComponent(UUID().uuidString)
        try data.write(to:file)
        return (status, file)
    }
    let note = vault.items.first { $0.type == 2 }!
    let updated = try await client.upload(SendFile(url:source), to:note, tokens:&tokens)
    let attached = try Item(updated, user:key, orgs:[:])
    let listed = try Attachments.list(attached)
    try expect(listed.count == 1 && listed[0].fileName == "live.bin")
    try await client.download(listed[0].id, of:attached, to:out, tokens:&tokens)
    try expect(Data(contentsOf:out) == plain)
    try await client.delete(listed[0].id, of:attached, tokens:&tokens)
    let after = try await server.request("/ciphers/" + note.id, tokens:&tokens)
    try expect(after.rows("attachments").isEmpty)
    print("live attachments ok")

    // Offline queue.
    let queue = OfflineQueue(folder:folder, key:deviceKey, accountId:"live")
    try await vault.fetch(server)
    tokens = try key.decrypt(vault.state.tokens)
    // Not the sample login: it asks for the master password again.
    let target = vault.items.first { $0.type == 3 }!
    let revision = target.raw.str("revisionDate")
    var edit = try vault.encode(["id":target.id, "revision":revision, "name":"Edited offline"])
    edit["folderId"] = target.raw["folderId"] ?? NSNull()
    try queue.update(target.id, body:edit)
    for kind in [Mutation.Kind.archive, .unarchive, .delete, .restore] { try queue.add(kind, target.id, revision:revision) }
    try queue.add(.favorite, target.id, revision:revision, favorite:false)
    let local = try queue.create(vault.encode(["name":"Made offline", "type":2]))
    try queue.add(.favorite, local, revision:nil, favorite:true)
    var report = try await queue.replay(server, tokens:&tokens)
    try expect(report.stopped.isEmpty && !report.offline && report.applied.count == 8, "\(report.stopped.map { ($0.kind, $0.problem) })")
    let now = try await server.request("/ciphers/" + target.id, tokens:&tokens)
    try expect(Item(now, user:key, orgs:[:]).summary.str("name") == "Edited offline")
    try expect(now["favorite"] as? Bool == false && !(now["deletedDate"] is String) && !(now["archivedDate"] is String))
    try expect(now.str("folderId") == target.raw.str("folderId"))
    let new = try await server.request("/ciphers/" + report.created[local]!, tokens:&tokens)
    try expect(new["favorite"] as? Bool == true)

    // A stale edit is stopped here, and by the server itself if sent anyway.
    // Its check allows one second of difference.
    try await Task.sleep(nanoseconds:2_100_000_000)
    var newer = now
    newer["name"] = try key.encrypt(Data("Changed elsewhere".utf8))
    newer["lastKnownRevisionDate"] = now.str("revisionDate")
    newer["encryptedFor"] = userId
    let remote = try await server.request("/ciphers/" + target.id, tokens:&tokens, method:"PUT", body:newer)
    try queue.update(target.id, body:edit)
    report = try await queue.replay(server, tokens:&tokens)
    try expect(report.stopped.map(\.problem) == [.changed])
    do {
        _ = try await server.request("/ciphers/" + target.id, tokens:&tokens, method:"PUT", body:edit)
        fatalError("server took a stale edit")
    } catch Failure.server(let status, let why) {
        print("live stale edit: HTTP \(status) \(why)")
        try expect(status == 400 && why.contains("client copy"))
    }
    sync = try await server.request("/sync", tokens:&tokens)
    try expect(sync.rows("ciphers").first { $0.str("id") == target.id }!.str("name") == remote.str("name"))
    // Gone for good.
    _ = try await server.request("/ciphers/" + target.id + "/delete", tokens:&tokens, method:"POST")
    try queue.wipe()
    try queue.add(.favorite, target.id, revision:remote.str("revisionDate"), favorite:true)
    report = try await queue.replay(server, tokens:&tokens)
    try expect(report.stopped.map(\.problem) == [.missing], "\(report)")
    print("live offline queue ok")
}

// A new key must be one ssh-keygen reads, with the public key and fingerprint Ward shows.
private func sshTests() throws {
    let made = SSHKey.generate(comment: "synthetic key")
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("ward-ssh-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: file) }
    try Data((made["privateKey"] ?? "").utf8).write(to: file)
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
    let keygen = Process(), out = Pipe()
    keygen.executableURL = URL(fileURLWithPath: "/usr/bin/ssh-keygen")
    keygen.arguments = ["-y", "-f", file.path]
    keygen.standardOutput = out
    try keygen.run()
    let printed = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    keygen.waitUntilExit()
    try expect(keygen.terminationStatus == 0 && printed.hasPrefix(made["publicKey"] ?? "missing"), "ssh-keygen reads the new key")
    try expect(SSHKey.parse(made["privateKey"] ?? "") == made, "parse round trip")
    try expect(made["keyFingerprint"]?.hasPrefix("SHA256:") == true, "fingerprint")
    try expect(SSHKey.parse("not a key") == nil && SSHKey.parse("-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----") == nil, "junk")
}

@main struct CoreParityTests {
    static func main() async throws {
        setvbuf(stdout, nil, _IOLBF, 0)
        try pinTests()
        try sshTests()
        try accountTests()
        try await attachmentTests()
        try transferTests()
        try healthTests()
        try await queueTests()
        if let address = ProcessInfo.processInfo.environment["WARD_VW"], let url = URL(string:address) {
            guard ["127.0.0.1", "localhost"].contains(url.host) else { fatalError("WARD_VW must be a throwaway server on this machine") }
            try await live(url)
        }
        print("Core parity tests passed")
    }
}
