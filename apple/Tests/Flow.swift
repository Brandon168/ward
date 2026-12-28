import Foundation
import CryptoKit

func check(_ test: @autoclosure () throws -> Bool, line: Int = #line) throws {
    if try !test() { fatalError("Check failed at \(line)") }
}
func refuses(_ fn: () throws -> Void, line: Int = #line) {
    do { try fn(); fatalError("Expected refusal at \(line)") } catch {}
}
func measure<T>(_ name: String, _ block: () throws -> T) rethrows -> T {
    var times = [Double]()
    var result = try block()
    for _ in 0..<15 {
        let start = DispatchTime.now().uptimeNanoseconds
        result = try block()
        times.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6)
    }
    times.sort()
    print(name, "median ms", times[7], "p95 ms", times[14])
    return result
}

@main struct Flow {
    static func main() async throws {
        try await sendFlow()
        let generated = try generate(["maxlength: 20; required: digit; allowed: upper, lower, digit; max-consecutive: 1;"],symbols:false)
        try check(generated.count == 20 && generated.contains(where: { $0.isNumber }) && generated.allSatisfy { $0.isNumber || $0.isLetter })
        refuses { _ = try generate(["maxlength: 4"],symbols:true) }
        let folder = URL(fileURLWithPath:".build").appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at:folder, withIntermediateDirectories:false)
        defer { try? FileManager.default.removeItem(at:folder) }
        let fixture = try Data(contentsOf:URL(fileURLWithPath:".build/input.json")).object()
        let argon = try JSONDecoder().decode(KDF.self,from:fixture.obj("argon").json())
        let password = fixture.str("password"), email = fixture.str("email")
        try check(argon.derive(password,email:email).base64EncodedString() == fixture.str("argonKey"))
        let kdf = try JSONDecoder().decode(KDF.self,from:fixture.obj("kdf").json())
        refuses { _ = try kdf.derive(password,email:email,pinned:argon) }
        refuses { _ = try Server("https://fake@other.example") }
        // Every request carries the Bitwarden client headers Vaultwarden 1.37.5
        // requires (it answers 400 version_header_missing without them).
        func client(_ req: URLRequest) throws {
            try check(req.value(forHTTPHeaderField:"Device-Type") == "1"
                      && req.value(forHTTPHeaderField:"Bitwarden-Client-Name") == "mobile"
                      && req.value(forHTTPHeaderField:"Bitwarden-Client-Version") == "2026.12.0")
        }
        let server = try Server("https://vault.example.org") { req in
            try client(req)
            switch req.url?.path {
            case "/identity/accounts/prelogin": return (200, fixture.obj("kdf"))
            case "/identity/connect/token":
                let form = String(decoding:req.httpBody!,as:UTF8.self).removingPercentEncoding!
                try check(form.contains("password="+fixture.str("auth")))
                if !form.contains("twoFactorToken=123456") { return (400,["TwoFactorProviders2":["0":NSNull()]]) }
                return (200,["Key":fixture.str("wrapped"),"access_token":"synthetic","refresh_token":"synthetic"])
            case "/api/sync": return (200,fixture.obj("sync"))
            default: throw Failure.network
            }
        }
        // Server address normalization: bare host, spaces, trailing slash and
        // scheme case; only HTTPS is ever accepted.
        try check(try Server("  EXAMPLE.org/ ").origin == "https://example.org")
        try check(try Server("HTTPS://Vault.Example.org/").origin == "https://vault.example.org")
        refuses { _ = try Server("http://vault.example.org") }
        refuses { _ = try Server("https://vault.example.org/sub") }
        refuses { _ = try Server("ftp://vault.example.org") }
        // Wrong credentials stay distinct from a server code such as a missing
        // client header, which is surfaced (sanitized: no email words).
        let wrongServer = try Server("https://vault.example.org") { req in
            switch req.url?.path {
            case "/identity/accounts/prelogin": return (200, fixture.obj("kdf"))
            case "/identity/connect/token": return (400, ["error":"invalid_grant","error_description":"Username or password is incorrect. Try again","ErrorModel":["Message":"Username or password is incorrect. Try again"]])
            default: return (404, [:])
            }
        }
        do {
            _ = try await Login(server:wrongServer,email:email,password:password,previous:nil).finish()
            fatalError("Wrong credentials accepted")
        } catch Failure.rejected {}
        let oldServer = try Server("https://vault.example.org") { req in
            switch req.url?.path {
            case "/identity/accounts/prelogin": return (200, fixture.obj("kdf"))
            case "/identity/connect/token": return (400, ["error":"version_header_missing","error_description":"Client version header missing for user@example.org","ErrorModel":["Message":"Client version header missing"]])
            default: return (404, [:])
            }
        }
        do {
            _ = try await Login(server:oldServer,email:email,password:password,previous:nil).finish()
            fatalError("Server rejection without a reason")
        } catch Failure.server(let code, let reason) {
            try check(code == 400 && reason.contains("version_header_missing") && !reason.contains("user@example.org") && !reason.contains("example.org"))
        }
        // An offered two-step method Ward cannot finish (WebAuthn 7, Duo 2).
        let keyOnly = try Server("https://vault.example.org") { req in
            switch req.url?.path {
            case "/identity/accounts/prelogin": return (200, fixture.obj("kdf"))
            case "/identity/connect/token": return (400, ["error":"invalid_grant","error_description":"Two factor required.","TwoFactorProviders":[7],"TwoFactorProviders2":["7":NSNull()]])
            default: return (404, [:])
            }
        }
        do {
            _ = try await Login(server:keyOnly,email:email,password:password,previous:nil).finish()
            fatalError("Unsupported two-step offered")
        } catch Failure.twoStepUnsupported {}
        let login = try await Login(server:server,email:email,password:password,previous:nil)
        let pending = try await login.finish()
        try check(pending == nil && login.providers == [0])
        let pair = try await login.finish(["challenge":login.challenge,"provider":0,"code":"123456"])!
        // A PKCS#8 organization RSA key (what Vaultwarden stores in
        // profile.privateKey) unwraps to PKCS#1 and decrypts "4." org keys.
        let org = fixture.obj("org")
        let pkcs8 = try Data(url64: org.str("pkcs8")), pkcs1 = try Data(url64: org.str("pkcs1"))
        try check(pkcs8 != pkcs1 && VaultKey.pkcs1(pkcs8) == pkcs1 && VaultKey.pkcs1(pkcs1) == nil)
        let orgs = try pair.1.organizations(org.obj("profile"))
        try check(orgs.count == 1)
        // A key already in PKCS#1 still works through the fallback.
        try check(try pair.1.organizations(org.obj("profilePkcs1")).count == 1)
        let orgKey = orgs[org.str("id")]!
        try check(try orgKey.text(org.obj("cipher").str("name")) == "Organization item")
        var orgState = pair.0
        orgState.sync = try (["profile":org.obj("profile"),"ciphers":[org.obj("cipher")]] as Object).json()
        let orgVault = try Vault(orgState, pair.1)
        try check(orgVault.items.count == 1 && orgVault.items[0].summary.str("username") == "org-fixture"
                    && orgVault.items[0].summary["password"] == nil)
        print("Native PKCS#8 organization key decrypt passed")
        var state = pair.0
        let store = Storage(folder:folder,key:SymmetricKey(size:.bits256),readBiometric:{ _ in pair.1.bytes },enroll:{_,_ in})
        let session = Session(storage:{store},transport:server.send,publish:{ _ in },prompt:{ _ in password },copy:{ _ in fatalError() })
        let credentials: Object = ["server":server.origin,"email":email,"password":password]
        let prompt = try await session.call("login",credentials)
        let promptChallenge = try prompt.required("challenge")
        // Pending two-step challenge is returned by list while locked so a
        // reloaded WebView resumes on the two-step screen instead of wiping it.
        let pendingList = try await session.call("list",[:])
        try check(pendingList["locked"] as? Bool == true && pendingList.rows("items").isEmpty
                  && pendingList.str("challenge") == promptChallenge
                  && (pendingList["providers"] as? [Int]) == [0])
        let code: Object = ["challenge":promptChallenge,"provider":0,"code":"123456"]
        _ = try await session.call("lock",[:])
        let clearedList = try await session.call("list",[:])
        try check(clearedList["challenge"] == nil)
        do {
            _ = try await session.call("twoStep",code)
            fatalError("Cancelled login succeeded")
        } catch Failure.authentication {}
        try check(!store.hasSnapshot)
        let retry = try await session.call("login",credentials)
        let retryChallenge = try retry.required("challenge")
        // A wrong/expired two-step code must keep the pending challenge alive so
        // the user can enter the next code without re-entering server/email/password.
        do {
            _ = try await session.call("twoStep",["challenge":retryChallenge,"provider":0,"code":"000000"])
            fatalError("Wrong two-step code accepted")
        } catch Failure.twoStepCode {}
        let stillPending = try await session.call("list",[:])
        try check(stillPending.str("challenge") == retryChallenge)
        _ = try await session.call("twoStep",["challenge":retryChallenge,"provider":0,"code":"123456"])
        let list = try await session.call("list",[:])
        try check(list.rows("items").count == 500)
        let note = try list.rows("items").first { $0["type"] as? Int == 2 }!.required("id")
        do {
            _ = try await session.call("openSend",["id":note])
            fatalError("Draft bypassed the note reprompt")
        } catch Failure.authentication {}
        _ = try await session.call("detail",["id":note])
        let draft = try await session.call("openSend",["id":note])
        try check(draft.count == 2 && draft.str("name") == "Z note" && draft.str("text") == "Synthetic body")
        _ = try await session.call("lock",[:])
        let lockedList = try await session.call("list",[:])
        try check(lockedList["locked"] as? Bool == true && lockedList.rows("items").isEmpty)
        print("Native cancellation, retry and lock passed")
        state = try store.read()!
        let archive = try Data(contentsOf:folder.appendingPathComponent("ward.cache"))
        try check(archive.range(of:Data("synthetic".utf8)) == nil && archive.range(of:pair.1.bytes) == nil)
        let offline = try measure("Open protected cache") { try store.read()! }
        refuses { _ = try offline.unlock(password:"wrong") }
        let key = try measure("Password unlock") { try offline.unlock(password:password) }
        let vault = try measure("List 500") { try Vault(offline,key) }
        try check(vault.items.count == 500)
        let provider = try measure("Provider handoff (synthetic biometrics)") {
            let saved = try store.read()!
            return try Vault(saved,saved.biometric(store),only:vault.items[0].id)
        }
        let item = try provider.find(vault.items[0].id)
        try check(item.summary["password"] == nil && item.summary["totp"] == nil && item.summary["passkeys"] == nil)
        let site = try Site("https://example.org/login")
        var protected = item.raw
        protected["reprompt"] = 1
        var restrictedState = state
        restrictedState.sync = try (["profile":fixture.obj("sync").obj("profile"),"ciphers":[protected]] as Object).json()
        var restricted = try Vault(restrictedState,key)
        refuses { _ = try restricted.find(item.id).detail() }
        refuses { try restricted.verify(item.id,password:"incorrect") }
        try restricted.verify(item.id,password:password)
        try check(restricted.find(item.id).detail().str("password") == "password-value")
        try check(restricted.encode(restricted.find(item.id).detail())["reprompt"] as? Int == 1)
        refuses { _ = try Vault(restrictedState,key).find(item.id).detail() }
        protected["viewPassword"] = false
        restrictedState.sync = try (["profile":fixture.obj("sync").obj("profile"),"ciphers":[protected]] as Object).json()
        restricted = try Vault(restrictedState,key)
        refuses { try restricted.verify(item.id,password:password) }
        let filled = try measure("Fill") { try item.fill(site,mode:"password") }
        try check(filled["username"] == nil && filled.str("password") == "password-value")
        refuses { _ = try item.fill(Site("https://example.org.evil.test"),mode:"form") }
        // Base domain (the default) ignores the port, as on the desktop. Host does not.
        try check(item.fill(Site("https://example.org:8443"),mode:"form").str("password") == "password-value")
        try check(!site.matches("https://example.org:8443",mode:1) && !Site("https://example.org:8443").matches("https://example.org",mode:1))
        refuses { _ = try item.fill(site,mode:"unknown") }
        refuses { _ = try Site("http://example.org") }
        refuses { _ = try key.decrypt(item.login.str("password")+"A") }
        try check(otp("otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8",now:59) == "94287082")
        let pk = try item.passkeys()[0], hash = Data("challenge".utf8).digest
        let assertion = try measure("Passkey") { try pk.sign(rp:site.host,hash:hash) }
        let secret = try key.text(item.login.rows("fido2Credentials")[0].str("keyValue"))
        let pub = try P256.Signing.PrivateKey(derRepresentation:Data(url64:secret)).publicKey
        try check(pub.isValidSignature(P256.Signing.ECDSASignature(derRepresentation:assertion.signature),for:assertion.auth+hash))
        refuses { _ = try pk.sign(rp:"other.test",hash:hash) }
        let registration = try Passkey.register(rp:site.host,user:"fixture",handle:Data([1,2,3]))
        var edit = try item.detail()
        edit["password"] = "new-value"
        let raw = try vault.encode(edit)
        try check(raw.str("extra") == "keep" && raw.obj("login").rows("fido2Credentials").count == 1)
        edit["revision"] = "stale"
        refuses { _ = try vault.encode(edit) }
        let output: Object = ["fields":registration.fields,"raw":raw,"key":key.bytes.base64EncodedString()]
        try output.json().write(to:URL(fileURLWithPath:".build/output.json"))
        let ticket = try Selection(target:site.url.absoluteString,tab:1,version:state.version,key:key.bytes,
                                   until:Date().addingTimeInterval(60),uptime:ProcessInfo.processInfo.systemUptime).seal(store)
        func open(_ snapshot: Snapshot, _ tab: Int = 1, _ address: String = "https://example.org/login") throws -> Data {
            try Selection.open(ticket,storage:store,state:snapshot,target:address,tab:tab).bytes
        }
        try check(open(state) == key.bytes)
        refuses { _ = try open(state,2) }
        refuses { _ = try open(state,1,"https://other.example.org") }
        let encrypted = try vault.encode(["type":4,"name":"Identity","identity":["address1":"Street","ssn":"never-fill"]])
        var identity = encrypted
        identity["id"] = UUID().uuidString
        let info = try Item(identity,user:key,orgs:[:]).fill(site,mode:"form",tokens:["address-line1"])
        try check(info.obj("fields").count == 1 && info.obj("fields").str("address1") == "Street")
        // Same answers as matchesPage in bw.js.
        let differ = try fixture.rows("matches").filter {
            try Site($0.str("page")).matches($0.str("uri"),mode:$0["mode"]) != ($0["ok"] as? Bool)
        }
        if !differ.isEmpty { fatalError("Matches differ from bw.js: \(differ.map { "\($0.str("page")) \($0.str("uri")) \($0["mode"] ?? "")" })") }
        var grouped = state
        grouped.sync = try (["profile":fixture.obj("sync").obj("profile"),"ciphers":[Any](),
            "domains":["equivalentDomains":[["one.example","two.example"]],
                       "globalEquivalentDomains":[["domains":["two.example","three.example"],"excluded":false],["domains":["one.example","four.example"],"excluded":true]]]] as Object).json()
        let wide = try Vault(grouped,key).widen(Site("https://www.one.example/"))
        try check(wide.matches("login.three.example",mode:nil) && !wide.matches("four.example",mode:nil) && !wide.matches("three.example",mode:1))
        // Listed by name then username. A damaged record is skipped, not fatal.
        var mixed = state, records = [Object]()
        for (name,user) in [("b","2"),("B","1"),("a","9"),("damaged","")] {
            var record = try vault.encode(["name":name,"username":user])
            record["id"] = UUID().uuidString
            if name == "damaged" { record["name"] = record.str("name")+"A" }
            records.append(record)
        }
        mixed.sync = try (["profile":fixture.obj("sync").obj("profile"),"ciphers":records] as Object).json()
        try check(Vault(mixed,key).items.map { $0.summary.str("name")+$0.summary.str("username") } == ["a9","b2","B1"])
        var update = provider
        try await update.fetch(server)
        try check(update.items.count == 500)
        try await safariSendFlow(vault,store:store)
        try store.revoke()
        try check(!store.isCurrent(offline.version))
        let locked = try store.read()!
        refuses { _ = try open(locked) }
        refuses { try store.commit(&state,replacing:offline.version) }
        print("Synthetic native flow passed")
    }
}
