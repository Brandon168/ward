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
    let text = try await server.sends(.create(draft),owner:owner,tokens:&tokens)
    try check(text.first?.content == draft.text)
    try check(text.first?.link.hasPrefix("https://example.org/#/send/" + access + "/") == true)
    let big = SendDraft(name:"synthetic",text:String(repeating:"X",count:110000))
    let large = try await server.sends(.create(big),owner:owner,tokens:&tokens)
    try check(large.first?.content == big.text)
    _ = try await server.sends(.create(draft),owner:owner,tokens:&tokens)
    let source = URL(fileURLWithPath:".build/synthetic.bin")
    defer { try? FileManager.default.removeItem(at:source) }
    try (Data(repeating:42,count:11*1024*1024) + Data([0,255,1])).write(to:source)
    draft = SendDraft(name:"synthetic",file:SendFile(url:source))
    let file = try await server.sends(.create(draft),owner:owner,tokens:&tokens)
    try check(file.first?.content == "synthetic.bin" && !deleted)
    try fixtures.json().write(to:URL(fileURLWithPath:".build/send.json"))
    fail = true
    do {
        _ = try await server.sends(.create(draft),owner:owner,tokens:&tokens)
        fatalError("Upload failure ignored")
    } catch Failure.network {}
    try check(deleted)
    print("Send vectors, request fixtures and failed upload rollback passed")
}
