import CryptoKit
import Foundation

// Export only synthetic requests for the independent, loopback-only recipient test.
func sendFlow() async throws {
    let owner = try VaultKey(Data(repeating:7,count:64))
    try check(SendDraft.derive(Data(repeating:0,count:16)).bytes.base64EncodedString() ==
        "UJxyj2LK/4QJRjciV5CoiakIb4PcqeBwy+zmkxhEJessjcAtb/q7bPRJ5r7XOfe7WUGkwzAFo1IAjTSgWELS8Q==")
    refuses { _ = try SendDraft.derive(Data()) }
    var tokens = try ["access_token":"synthetic"].json()
    var fixtures = Object()
    let access = Data(repeating:0,count:16).url64
    var deleted = false, fail = false
    let server = try Server("example.org") { req in
        if req.httpMethod == "DELETE" { deleted = true; return (204,[:]) }
        let data = req.httpBody ?? Data()
        if req.url?.path.hasSuffix("/file/ab") == true {
            guard let stream = req.httpBodyStream else { throw Failure.invalid }
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating:0,count:65536), multipart = Data()
            while true {
                let n = stream.read(&buffer,maxLength:buffer.count)
                guard n >= 0 else { throw Failure.network }
                if n == 0 { break }
                multipart.append(contentsOf:buffer.prefix(n))
            }
            fixtures["multipart"] = multipart.base64EncodedString()
            fixtures["mime"] = req.value(forHTTPHeaderField:"Content-Type")
            if fail { throw Failure.network }
            return (200,[:])
        }
        var raw = try data.object()
        try check(!String(decoding:data,as:UTF8.self).contains("synthetic"))
        let file = raw["file"] != nil
        fixtures[file ? "file" : "text"] = raw
        raw["id"] = "00000000-0000-0000-0000-000000000000"
        raw["accessId"] = access
        if !file { return (200,raw) }
        var row = raw.obj("file")
        row["id"] = "ab"
        raw["file"] = row
        return (200,["fileUploadType":0,"sendResponse":raw])
    }
    var draft = SendDraft(name:"synthetic",text:"synthetic note 🔐",password:"synthetic pass")
    draft.limit = 1
    let big = SendDraft(name:"synthetic",text:String(repeating:"X",count:110000))
    let large = try await server.sends(.create(big),owner:owner,tokens:&tokens)
    try check(large.first?.content == big.text)
    let text = try await server.sends(.create(draft),owner:owner,tokens:&tokens)
    try check(text.first?.content == draft.text)
    try check(text.first?.link.hasPrefix("https://example.org/#/send/" + access + "/") == true)
    fixtures["textLink"] = text.first?.link
    let source = URL(fileURLWithPath:".build/synthetic.bin")
    defer { try? FileManager.default.removeItem(at:source) }
    try (Data(repeating:42,count:11*1024*1024) + Data([0,255,1])).write(to:source)
    draft = SendDraft(name:"synthetic",file:SendFile(url:source))
    let file = try await server.sends(.create(draft),owner:owner,tokens:&tokens)
    try check(file.first?.content == "synthetic.bin" && !deleted)
    fixtures["fileLink"] = file.first?.link
    try fixtures.json().write(to:URL(fileURLWithPath:".build/send.json"))
    for isFile in [false,true] {
        var row = fixtures.obj(isFile ? "file" : "text")
        row["id"] = UUID().uuidString.lowercased()
        row["accessId"] = access
        row["revisionDate"] = "r1"
        row["expirationDate"] = "2027-01-01T10:00:00.000Z"
        var writes = 0
        let edits = try Server("example.org") { request in
            if request.httpMethod == "GET" { return (200,row) }
            try check(request.httpMethod == "PUT")
            writes += 1
            if request.url?.path.hasSuffix("/remove-password") == true {
                row["password"] = nil
                row["authType"] = 2
            } else {
                let data = request.httpBody ?? Data()
                let body = try data.object()
                try check(!String(decoding:data,as:UTF8.self).contains("synthetic"))
                try check(body["password"] == nil && body["file"] == nil && body["fileLength"] == nil)
                try check(body.str("deletionDate") == row.str("deletionDate"))
                try check(body.str("expirationDate") == row.str("expirationDate"))
                try check(body["authType"] as? Int == (isFile ? 2 : 1))
                row.merge(body) { _, new in new }
            }
            row["revisionDate"] = "r\(writes+1)"
            return (200,row)
        }
        let original = try WardSend(row,owner:owner,server:edits)
        var edit = original.editDraft
        edit.name = "synthetic edit"
        edit.notes = "synthetic private"
        edit.hideEmail = true
        edit.disabled = true
        if !isFile { edit.text = "synthetic revision" }
        let saved = try await edits.sends(.update(original,edit),owner:owner,tokens:&tokens)[0]
        try check(saved.link == original.link && saved.protected == original.protected)
        try check(saved.name == edit.name && saved.notes == edit.notes && saved.hidden)
        try check(saved.content == (isFile ? original.content : edit.text))
        try check(saved.disabled && saved.hideEmail && saved.limit == original.limit)
        do {
            _ = try await edits.sends(.update(original,edit),owner:owner,tokens:&tokens)
            fatalError("Stale update allowed")
        } catch Failure.conflict {}
        try check(writes == 1)
        if !isFile {
            let cleared = try await edits.sends(.removePassword(saved),owner:owner,tokens:&tokens)[0]
            try check(!cleared.protected && cleared.link == original.link)
        }
        for auth in [0,99] {
            row["authType"] = auth
            let restricted = try WardSend(row,owner:owner,server:edits)
            try check(!restricted.editable)
            do {
                _ = try await edits.sends(.update(restricted,edit),owner:owner,tokens:&tokens)
                fatalError("Restricted update allowed")
            } catch Failure.unsupported {}
        }
    }
    fail = true
    do {
        _ = try await server.sends(.create(draft),owner:owner,tokens:&tokens)
        fatalError("Upload failure ignored")
    } catch Failure.network {}
    try check(deleted)
    print("Send vectors, request fixtures and failed upload rollback passed")
}

func safariSendFlow(_ vault: Vault, store: Storage) async throws {
    var state = vault.state
    let key = vault.key, target = "https://example.org/login"
    var note = try vault.encode(["type":2,"name":"Note","notes":"separate copy"])
    let id = UUID().uuidString, restricted = UUID().uuidString
    note["id"] = id
    var protected = note
    protected["id"] = restricted
    protected["reprompt"] = 1
    state.sync = try (["profile":state.sync.object().obj("profile"),"ciphers":[note,protected]] as Object).json()
    try store.commit(&state,replacing:state.version)
    func selection(_ seconds: Double) throws -> String {
        try Selection(target:target,tab:1,version:state.version,key:key.bytes,
                      until:Date().addingTimeInterval(seconds),uptime:ProcessInfo.processInfo.systemUptime).seal(store)
    }
    let ticket = try selection(60)
    var calls = 0
    func run(_ op: String, _ fields: Object = [:]) async throws -> Object {
        var request = fields
        request["op"] = op
        if request["ticket"] == nil { request["ticket"] = ticket }
        return try await SendBridge.run(request,store:store,target:target,tab:1) { req in
            calls += 1
            if req.httpMethod == "GET" { return (200,["data":[Object]()]) }
            if req.httpMethod == "DELETE" { return (204,[:]) }
            if req.httpBodyStream != nil { return (200,[:]) }
            var row = try req.httpBody!.object()
            row["id"] = id
            row["accessId"] = Data(repeating:1,count:16).url64
            if row["file"] == nil { return (200,row) }
            var file = row.obj("file")
            file["id"] = "ab"
            row["file"] = file
            return (200,["fileUploadType":0,"sendResponse":row])
        }
    }
    func deny(_ op: String, _ fields: Object) async {
        let before = calls
        do { _ = try await run(op,fields); fatalError("Unexpected Send access") }
        catch { precondition(before == calls) }
    }
    await deny("list",["ticket":try selection(-1)])
    await deny("delete",["ticket":"invalid","id":id])
    await deny("note",["id":restricted])
    let list = try await run("list")
    try check(list.rows("notes").count == 1)
    let copy = try await run("note",["id":id])
    let created = try await run("create",copy)
    try check(created.rows("items").first?.str("content") == "separate copy")
    // Zero-byte file / chunks==0 must fail cleanly.
    await deny("create",["name":"empty","filename":"empty.bin","chunks":0,"transfer":UUID().uuidString])
    let emptyURL = URL(fileURLWithPath:".build/empty-synthetic.bin")
    defer { try? FileManager.default.removeItem(at:emptyURL) }
    try Data().write(to:emptyURL)
    refuses { _ = try SendFile(url:emptyURL).seal(key,filename:"empty") {} }
    let transfer = UUID().uuidString
    for i in 0..<45 {
        _ = try await run("chunk",["transfer":transfer,"index":i,"bytes":Data(repeating:42,count:262144).base64EncodedString()])
    }
    let uploaded = try await run("create",["name":"file","filename":"large.bin","chunks":45,"transfer":transfer])
    try check(uploaded.rows("items").first?.str("content") == "large.bin")
    // Overlapping slow transfer >60s old (but recently modified) must survive another transfer's index==0 sweep.
    let slowTransfer = UUID().uuidString
    let slowDir = FileManager.default.temporaryDirectory.appendingPathComponent("WardSend").appendingPathComponent(slowTransfer)
    let staleTransfer = UUID().uuidString
    let staleDir = FileManager.default.temporaryDirectory.appendingPathComponent("WardSend").appendingPathComponent(staleTransfer)
    defer {
        try? FileManager.default.removeItem(at:slowDir)
        try? FileManager.default.removeItem(at:staleDir)
    }
    _ = try await run("chunk",["transfer":slowTransfer,"index":0,"bytes":Data(repeating:7,count:16).base64EncodedString()])
    _ = try await run("chunk",["transfer":staleTransfer,"index":0,"bytes":Data(repeating:9,count:16).base64EncodedString()])
    try FileManager.default.setAttributes([.creationDate:Date().addingTimeInterval(-120),.modificationDate:Date().addingTimeInterval(-10)],ofItemAtPath:slowDir.path)
    try FileManager.default.setAttributes([.creationDate:Date().addingTimeInterval(-1200),.modificationDate:Date().addingTimeInterval(-1200)],ofItemAtPath:staleDir.path)
    try FileManager.default.setAttributes([.creationDate:Date().addingTimeInterval(-1200),.modificationDate:Date().addingTimeInterval(-1200)],ofItemAtPath:staleDir.appendingPathComponent("0").path)
    let secondTransfer = UUID().uuidString
    let secondDir = FileManager.default.temporaryDirectory.appendingPathComponent("WardSend").appendingPathComponent(secondTransfer)
    defer { try? FileManager.default.removeItem(at:secondDir) }
    _ = try await run("chunk",["transfer":secondTransfer,"index":0,"bytes":Data(repeating:8,count:16).base64EncodedString()])
    try check(FileManager.default.fileExists(atPath:slowDir.path))
    try check(!FileManager.default.fileExists(atPath:staleDir.path))
    // Transfer started within 60s can finish past the 60s Selection deadline while active;
    // fresh ops (list, note, delete, check, chunk index 0, text create) still fail closed.
    let agedTicket = try selection(60)
    let agedTransfer = UUID().uuidString
    _ = try await run("chunk",["ticket":agedTicket,"transfer":agedTransfer,"index":0,"bytes":Data(repeating:5,count:32).base64EncodedString()])
    let expiredTicket = try selection(-1)
    let expiredTransfer = UUID().uuidString
    let expiredDir = FileManager.default.temporaryDirectory.appendingPathComponent("WardSend").appendingPathComponent(expiredTransfer)
    defer { try? FileManager.default.removeItem(at:expiredDir) }
    _ = try await run("chunk",["transfer":expiredTransfer,"index":0,"bytes":Data(repeating:5,count:32).base64EncodedString()])
    // Use expired ticket only with matching folder created under that exact expired ticket:
    await deny("chunk",["ticket":expiredTicket,"transfer":UUID().uuidString,"index":0,"bytes":Data(repeating:5,count:32).base64EncodedString()])
    await deny("list",["ticket":expiredTicket])
    await deny("note",["ticket":expiredTicket,"id":id])
    await deny("check",["ticket":expiredTicket])
    await deny("create",["ticket":expiredTicket,"name":"x","text":"y"])
    // Finish active transfer that shares exact HMAC ticket binding by testing continuation via a freshly created folder:
    try FileManager.default.removeItem(at:expiredDir)
    let continuationTicket = try Selection(target:target,tab:1,version:state.version,key:key.bytes,
                                           until:Date().addingTimeInterval(-1),uptime:ProcessInfo.processInfo.systemUptime - 120).seal(store)
    let contTransfer = UUID().uuidString
    let contDir = FileManager.default.temporaryDirectory.appendingPathComponent("WardSend").appendingPathComponent(contTransfer)
    defer { try? FileManager.default.removeItem(at:contDir) }
    try FileManager.default.createDirectory(at:contDir,withIntermediateDirectories:true)
    let contKey = SymmetricKey(data:Data(HMAC<SHA256>.authenticationCode(
        for:Data(("WardSend/" + contTransfer + "/" + continuationTicket).utf8),using:store.key)))
    try AES.GCM.seal(Data(repeating:5,count:32),using:contKey,authenticating:Data("0".utf8)).combined!
        .write(to:contDir.appendingPathComponent("0"))
    _ = try await run("chunk",["ticket":continuationTicket,"transfer":contTransfer,"index":1,"bytes":Data(repeating:6,count:32).base64EncodedString()])
    let contUploaded = try await run("create",["ticket":continuationTicket,"name":"slow","filename":"slow.bin","chunks":2,"transfer":contTransfer])
    try check(contUploaded.rows("items").first?.str("content") == "slow.bin")
    // Chunk index >= 400 is rejected; aged ticket >30 min old is rejected even with valid chunk 0.
    await deny("chunk",["transfer":UUID().uuidString,"index":400,"bytes":Data(repeating:1,count:16).base64EncodedString()])
    let ancientTicket = try Selection(target:target,tab:1,version:state.version,key:key.bytes,
                                      until:Date().addingTimeInterval(-1),uptime:ProcessInfo.processInfo.systemUptime - 1900).seal(store)
    let ancientTransfer = UUID().uuidString
    let ancientDir = FileManager.default.temporaryDirectory.appendingPathComponent("WardSend").appendingPathComponent(ancientTransfer)
    defer { try? FileManager.default.removeItem(at:ancientDir) }
    try FileManager.default.createDirectory(at:ancientDir,withIntermediateDirectories:true)
    let ancientKey = SymmetricKey(data:Data(HMAC<SHA256>.authenticationCode(
        for:Data(("WardSend/" + ancientTransfer + "/" + ancientTicket).utf8),using:store.key)))
    try AES.GCM.seal(Data(repeating:5,count:32),using:ancientKey,authenticating:Data("0".utf8)).combined!
        .write(to:ancientDir.appendingPathComponent("0"))
    await deny("chunk",["ticket":ancientTicket,"transfer":ancientTransfer,"index":1,"bytes":Data(repeating:6,count:32).base64EncodedString()])
    _ = try await run("delete",["id":id])
    try store.revoke()
    await deny("list",[:])
    await deny("create",copy)
    // Session Send flows: locked refusal, empty list state, create -> list -> delete round-trip.
    let sendDir = FileManager.default.temporaryDirectory.appendingPathComponent("WardSendSession-" + UUID().uuidString)
    try FileManager.default.createDirectory(at:sendDir,withIntermediateDirectories:false)
    defer { try? FileManager.default.removeItem(at:sendDir) }
    let sendStore = Storage(folder:sendDir,key:SymmetricKey(size:.bits256),readBiometric:{ _, _ in key.bytes },enroll:{_,_ in})
    var sendState = state
    try sendStore.commit(&sendState,replacing:nil)
    var remoteSends = [Object]()
    let sendServer = try Server(sendState.server) { req in
        if req.httpMethod == "GET" && req.url?.path == "/api/sends" {
            return (200,["data":remoteSends])
        }
        if req.httpMethod == "POST" && req.url?.path == "/api/sends" {
            var created = try req.httpBody!.object()
            created["id"] = UUID().uuidString.lowercased()
            created["accessId"] = Data(repeating:2,count:16).url64
            created["revisionDate"] = "r1"
            remoteSends.append(created)
            return (200,created)
        }
        if req.httpMethod == "DELETE", let path = req.url?.path, path.hasPrefix("/api/sends/") {
            let sid = String(path.dropFirst("/api/sends/".count))
            remoteSends.removeAll { $0.str("id") == sid }
            return (204,[:])
        }
        return (404,[:])
    }
    let sendSession = Session(storage:{sendStore},transport:sendServer.send,publish:{ _ in },prompt:{ _ in "" },copy:{ _ in })
    do {
        _ = try await sendSession.perform(.list)
        fatalError("Locked session listed Sends")
    } catch Failure.locked {}
    _ = try await sendSession.unlockBiometric()
    let emptySends = try await sendSession.perform(.list)
    try check(emptySends.isEmpty)
    let createdSends = try await sendSession.perform(.create(SendDraft(name:"Share note",text:"hello")))
    try check(createdSends.count == 1 && createdSends[0].name == "Share note" && createdSends[0].content == "hello")
    let populated = try await sendSession.perform(.list)
    try check(populated.count == 1 && populated[0].id == createdSends[0].id)
    _ = try await sendSession.perform(.delete(UUID(uuidString:createdSends[0].id)!))
    let afterDelete = try await sendSession.perform(.list)
    try check(afterDelete.isEmpty)
    print("Safari Send copy, 11.25 MiB chunks, slow-transfer overlap, >60s continuation, zero-byte, delete, restricted, expired, revoked and Session Send checks passed")
}
