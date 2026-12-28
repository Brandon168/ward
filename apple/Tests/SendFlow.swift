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
    let transfer = UUID().uuidString
    for i in 0..<45 {
        _ = try await run("chunk",["transfer":transfer,"index":i,"bytes":Data(repeating:42,count:262144).base64EncodedString()])
    }
    let uploaded = try await run("create",["name":"file","filename":"large.bin","chunks":45,"transfer":transfer])
    try check(uploaded.rows("items").first?.str("content") == "large.bin")
    _ = try await run("delete",["id":id])
    try store.revoke()
    await deny("list",[:])
    await deny("create",copy)
    print("Safari Send copy, 11.25 MiB chunks, delete, restricted, expired and revoked checks passed")
}
