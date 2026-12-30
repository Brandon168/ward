import CryptoKit
import Foundation

// Signed page updates against a fake server, a throwaway key and a temporary folder.
private final class Shelf: @unchecked Sendable {
    var served: [String:Data] = [:]
    var asked: [String] = []
    func fetch(_ url: URL) throws -> Data {
        asked.append(url.path)
        guard let data = served[url.path] else { throw URLError(.cannotConnectToHost) }
        return data
    }
    func publish(_ version: Int, _ files: [String:String], key: Curve25519.Signing.PrivateKey, host: Int = 1, path: String = "/ui/host-1.json") throws {
        var listed = Object()
        for (name,text) in files {
            let data = Data(text.utf8), hash = SHA256.hash(data:data).map { String(format:"%02x",$0) }.joined()
            listed[name] = ["sha256":hash,"size":data.count] as Object
            served["/ui/files/"+hash] = data
        }
        let manifest = try (["version":version,"host":host,"files":listed] as Object).json()
        served[path] = try (["manifest":manifest.base64EncodedString(),
            "signature":key.signature(for:Data("Ward UI v1\n".utf8)+manifest).base64EncodedString()] as Object).json()
    }
}

func updateFlow() async throws {
    let manager = FileManager.default, key = Curve25519.Signing.PrivateKey(), shelf = Shelf()
    let root = manager.temporaryDirectory.appendingPathComponent("ward-ui-"+UUID().uuidString,isDirectory:true)
    let suite = "ward-ui-"+UUID().uuidString, defaults = UserDefaults(suiteName:suite)!
    defer { try? manager.removeItem(at:root); defaults.removePersistentDomain(forName:suite) }
    func updates(builtIn: Int = 10, key pinned: Curve25519.Signing.PublicKey? = nil, source: String = "https://ui.example.com/ui") -> Updates? {
        Updates(builtIn:Page(version:builtIn,index:URL(fileURLWithPath:"/built-in/index.html"),downloaded:false),host:1,
                key:(pinned ?? key.publicKey).rawRepresentation.base64EncodedString(),source:source,root:root,defaults:defaults) { try shelf.fetch($0) }
    }
    let app = updates()!
    let one = ["index.html":"<p>one","ward.js":"one"]
    func refused(_ why: Updates.Refusal, line: Int = #line) async throws {
        do { _ = try await app.stage(); fatalError("Expected refusal at \(line)") }
        catch let error as Updates.Refusal { try check(error == why,line:line) }
        try check(((try? manager.contentsOfDirectory(atPath:root.path)) ?? []).filter { Int($0) == nil }.isEmpty,line:line)
    }
    func staged(_ version: Int?, line: Int = #line) async throws {
        let got = try await app.stage()
        try check(got == version,line:line)
    }
    // A build without a source or key, or with a plain one, never updates.
    try check(updates(source:"") == nil && updates(source:"http://ui.example.com") == nil)
    // Offline is silent and leaves the built-in page.
    await app.check()
    try check(app.page().version == 10 && !app.page().downloaded)
    // Wrong key, changed manifest, wrong host version, bad names, no index, changed or missing file.
    try shelf.publish(11,one,key:Curve25519.Signing.PrivateKey())
    try await refused(.signature)
    try shelf.publish(11,one,key:key)
    let good = shelf.served["/ui/host-1.json"]!
    var bent = try good.object()
    var bytes = Data(base64Encoded:bent.str("manifest"))!
    bytes[bytes.count/2] ^= 1
    bent["manifest"] = bytes.base64EncodedString()
    shelf.served["/ui/host-1.json"] = try bent.json()
    try await refused(.signature)
    shelf.served["/ui/host-1.json"] = Data("<html>".utf8)
    try await refused(.signature)
    try shelf.publish(11,one,key:key,host:2)
    try await refused(.host)
    for name in ["../evil.js","a/b.js","/etc/x",".hidden","..",""] {
        try shelf.publish(11,one.merging([name:"x"]) { $1 },key:key)
        try await refused(.files)
    }
    try shelf.publish(11,["ward.js":"one"],key:key)
    try await refused(.files)
    try shelf.publish(11,one,key:key)
    let files = shelf.served.filter { $0.key.hasPrefix("/ui/files/") && $0.value == Data("one".utf8) }
    shelf.served[files.first!.key] = Data("two".utf8)
    try await refused(.content)
    shelf.served[files.first!.key] = nil
    do { _ = try await app.stage(); fatalError("Expected a missing file") } catch is URLError {}
    try check(!app.page().downloaded)
    // A good one is used, and downloaded once.
    try shelf.publish(11,one,key:key)
    try await staged(11)
    try await staged(nil)
    let page = app.page()
    try check(page.version == 11 && page.downloaded && String(contentsOf:page.index,encoding:.utf8) == "<p>one")
    try check(manager.contentsOfDirectory(atPath:root.path) == ["11"])
    // Same or older never replaces it. A newer one waits until the next load.
    try shelf.publish(10,["index.html":"old"],key:key)
    try await staged(nil)
    try shelf.publish(12,["index.html":"<p>two"],key:key)
    try check(!app.hasNewer(than:page))
    try await staged(12)
    try check(app.hasNewer(than:page) && manager.fileExists(atPath:page.index.path))
    try check(app.page().version == 12 && manager.contentsOfDirectory(atPath:root.path) == ["12"])
    let time = DispatchTime.now().uptimeNanoseconds
    _ = app.page()
    print("Page choice ms",Double(DispatchTime.now().uptimeNanoseconds-time)/1e6)
    // A newer app's own copy wins, and a different pinned key trusts nothing stored.
    try check(updates(builtIn:12)!.page().version == 12 && !updates(builtIn:12)!.page().downloaded)
    try await staged(12)
    try check(!updates(key:Curve25519.Signing.PrivateKey().publicKey)!.page().downloaded)
    // Changed, added, linked or missing files on the phone. Damage can be downloaded again.
    let folder = root.appendingPathComponent("12/files")
    for spoil in [{ try Data("x".utf8).write(to:folder.appendingPathComponent("index.html")) },
                  { try Data("x".utf8).write(to:folder.appendingPathComponent("extra.js")) },
                  { try manager.removeItem(at:folder.appendingPathComponent("index.html")) },
                  { let index = folder.appendingPathComponent("index.html"), other = root.appendingPathComponent("elsewhere")
                    try? manager.removeItem(at:other)
                    try manager.moveItem(at:index,to:other)
                    try manager.createSymbolicLink(at:index,withDestinationURL:other) }] {
        try await staged(12)
        try spoil()
        try check(!app.page().downloaded && !manager.fileExists(atPath:folder.path))
    }
    // An older signed bundle can't come back even then.
    try shelf.publish(11,one,key:key)
    try await staged(nil)
    // A page that didn't work is never loaded or fetched again. A rollback under a higher number is.
    try shelf.publish(12,["index.html":"<p>two"],key:key)
    try await staged(12)
    app.reject(app.page())
    try check(!app.page().downloaded)
    try await staged(nil)
    try shelf.publish(13,one,key:key)
    try await staged(13)
    try check(app.page().version == 13)
    print("Signed page updates: signature, host, files, order, damage and fallback passed")
}
