import AuthenticationServices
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
        refuses { _ = try generate(["maxlength: 16;" + "ABCDEFGHabcdefgh".map { " required: [\($0)];" }.joined()],symbols:true) }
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
        // A background sync or token refresh never holds off the lock; the user's own use does.
        let left = await session.remaining()
        try await session.sync()
        let before = await session.remaining()
        await session.touch()
        let after = await session.remaining()
        try check(before < left && after > before)
        // Signing in again keeps the account's id, so its PIN and queued edits still open.
        try await session.setPIN("1234")
        let account = try store.read()!.account
        _ = try await session.call("lock",[:])
        let again = try await session.call("login",credentials)
        _ = try await session.call("twoStep",["challenge":again.required("challenge"),"provider":0,"code":"123456"])
        try check(store.read()!.account == account)
        _ = try await session.call("lock",[:])
        _ = try await session.unlockPIN("1234")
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
        let totp59 = try otpDetails("otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8",now:59)
        try check(totp59.code == "94287082" && totp59.left == 1 && totp59.period == 30)
        let totp60 = try otpDetails("otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8",now:60)
        try check(totp60.left == 30 && totp60.period == 30 && totp60.code != totp59.code)
        let totpMid = try otpDetails("JBSWY3DPEHPK3PXP",now:74.9)
        try check(totpMid.code.count == 6 && totpMid.left == 16 && totpMid.period == 30)
        let totp60s119 = try otpDetails("otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=6&period=60&algorithm=SHA256",now:119)
        let totp60s120 = try otpDetails("otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=6&period=60&algorithm=SHA256",now:120)
        try check(totp60s119.left == 1 && totp60s119.period == 60 && totp60s120.left == 60 && totp60s120.period == 60 && totp60s119.code != totp60s120.code)
        refuses { _ = try otpDetails("") }
        refuses { _ = try otpDetails("JBSWY3DPEHPK3PXP",now:-1) }
        refuses { _ = try otpDetails("JBSWY3DPEHPK3PXP",now:.nan) }
        refuses { _ = try otpDetails("otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=0",now:59) }
        refuses { _ = try otpDetails("otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP&counter=1",now:59) }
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
        // Lifecycle policy tests: cold launch, cancel, inactive/active callbacks,
        // background/foreground, explicit lock, typing, pending 2FA, stale prompt.
        var policy = UnlockPolicy()
        let cold = policy.beginAutoPrompt(isActive:true,hasSnapshot:true,vaultOpened:false,hasPendingLogin:false,biometricsReady:true,isTyping:false)
        try check(cold == 1 && !policy.mayAutoPrompt && policy.prompting)
        // Face ID sheet triggers inactive/active without entering background: must not repeat.
        try check(policy.beginAutoPrompt(isActive:true,hasSnapshot:true,vaultOpened:false,hasPendingLogin:false,biometricsReady:true,isTyping:false) == nil)
        policy.finishPrompt(generation:cold!)
        try check(!policy.prompting && !policy.mayAutoPrompt)
        // Manual retry remains available after Cancel.
        let retryPrompt = policy.beginManualPrompt()
        try check(retryPrompt != nil && policy.beginManualPrompt() == nil)
        policy.finishPrompt(generation:retryPrompt!)
        // Entering background and genuinely foregrounding re-arms auto-prompt once.
        policy.didEnterBackground()
        try check(!policy.mayAutoPrompt && policy.enteredBackground)
        policy.willEnterForeground()
        try check(policy.mayAutoPrompt && !policy.enteredBackground)
        try check(policy.beginAutoPrompt(isActive:false,hasSnapshot:true,vaultOpened:false,hasPendingLogin:false,biometricsReady:true,isTyping:false) == nil)
        let fgPrompt = policy.beginAutoPrompt(isActive:true,hasSnapshot:true,vaultOpened:false,hasPendingLogin:false,biometricsReady:true,isTyping:false)
        try check(fgPrompt != nil)
        // Background cancels in-flight prompt and invalidates its generation.
        policy.didEnterBackground()
        try check(!policy.isCurrent(generation:fgPrompt!) && !policy.prompting)
        // Explicit lock never auto-unlocks on foreground.
        policy.didLock(explicit:true)
        policy.willEnterForeground()
        try check(!policy.mayAutoPrompt)
        policy.didEnterBackground()
        policy.willEnterForeground()
        try check(!policy.mayAutoPrompt)
        // Timeout (non-explicit) lock re-arms only after a genuine background + foreground.
        var timeoutPolicy = UnlockPolicy()
        timeoutPolicy.didLock(explicit:false)
        timeoutPolicy.willEnterForeground()
        try check(!timeoutPolicy.mayAutoPrompt)
        timeoutPolicy.didEnterBackground()
        timeoutPolicy.willEnterForeground()
        try check(timeoutPolicy.mayAutoPrompt)
        // Typing suppresses auto-prompt.
        var typingPolicy = UnlockPolicy()
        typingPolicy.didInteractWithPassword()
        try check(typingPolicy.beginAutoPrompt(isActive:true,hasSnapshot:true,vaultOpened:false,hasPendingLogin:false,biometricsReady:true,isTyping:false) == nil)
        var typingPolicy2 = UnlockPolicy()
        try check(typingPolicy2.beginAutoPrompt(isActive:true,hasSnapshot:true,vaultOpened:false,hasPendingLogin:false,biometricsReady:true,isTyping:true) == nil && !typingPolicy2.mayAutoPrompt)
        // Pending 2FA / signed out / unavailable biometrics never auto-prompt.
        var pendingPolicy = UnlockPolicy()
        try check(pendingPolicy.beginAutoPrompt(isActive:true,hasSnapshot:true,vaultOpened:false,hasPendingLogin:true,biometricsReady:true,isTyping:false) == nil)
        var signedOutPolicy = UnlockPolicy()
        try check(signedOutPolicy.beginAutoPrompt(isActive:true,hasSnapshot:false,vaultOpened:false,hasPendingLogin:false,biometricsReady:true,isTyping:false) == nil)
        var noBioPolicy = UnlockPolicy()
        try check(noBioPolicy.beginAutoPrompt(isActive:true,hasSnapshot:true,vaultOpened:false,hasPendingLogin:false,biometricsReady:false,isTyping:false) == nil)
        // Session biometric availability, cancel, retry, and epoch-scoped rollback.
        let bioDir = folder.appendingPathComponent("bio-" + UUID().uuidString)
        try FileManager.default.createDirectory(at:bioDir,withIntermediateDirectories:false)
        var enrolled = true, shouldCancel = true
        let bioStore = Storage(folder:bioDir,key:SymmetricKey(size:.bits256),readBiometric:{ _, _ in
            if shouldCancel { throw Failure.cancelled }
            return pair.1.bytes
        },hasBiometric:{ _ in enrolled },enroll:{_,_ in})
        let bioSession = Session(storage:{bioStore},transport:server.send,publish:{ _ in },prompt:{ _ in password },copy:{ _ in fatalError() })
        let availSignedOut = await bioSession.biometricAvailability(hardwareAvailable:true)
        try check(availSignedOut == .signedOut)
        var freshBioState = pair.0
        freshBioState.passwordAt = Date()
        try bioStore.commit(&freshBioState,replacing:nil)
        let availReady = await bioSession.biometricAvailability(hardwareAvailable:true)
        try check(availReady == .ready)
        let availNoHw = await bioSession.biometricAvailability(hardwareAvailable:false)
        try check(availNoHw == .unavailable)
        enrolled = false
        let availNoEnroll = await bioSession.biometricAvailability(hardwareAvailable:true)
        try check(availNoEnroll == .notEnrolled)
        enrolled = true
        freshBioState.passwordAt = Date().addingTimeInterval(-15 * 86400)
        try bioStore.commit(&freshBioState,replacing:freshBioState.version)
        let availRenewal = await bioSession.biometricAvailability(hardwareAvailable:true)
        try check(availRenewal == .renewalDue)
        freshBioState.passwordAt = Date()
        try bioStore.commit(&freshBioState,replacing:freshBioState.version)
        // Stale password window and missing enrollment refuse biometric unlock directly.
        enrolled = false
        do {
            _ = try await bioSession.unlockBiometric()
            fatalError("Missing biometric enrollment unlocked")
        } catch Failure.invalid {}
        enrolled = true
        freshBioState.passwordAt = Date().addingTimeInterval(-15 * 86400)
        try bioStore.commit(&freshBioState,replacing:freshBioState.version)
        do {
            _ = try await bioSession.unlockBiometric()
            fatalError("Expired renewal window unlocked")
        } catch Failure.authentication {}
        freshBioState.passwordAt = Date()
        try bioStore.commit(&freshBioState,replacing:freshBioState.version)
        // Concurrent list while biometric prompt is waiting stays locked instead of throwing busy.
        let bioEntered = DispatchSemaphore(value:0), bioRelease = DispatchSemaphore(value:0)
        let waitStore = Storage(folder:bioDir,key:bioStore.key,readBiometric:{ _, _ in
            bioEntered.signal()
            _ = bioRelease.wait(timeout:.now() + 2)
            throw Failure.cancelled
        },hasBiometric:{ _ in true },enroll:{_,_ in})
        let waitSession = Session(storage:{waitStore},transport:server.send,publish:{ _ in },prompt:{ _ in password },copy:{ _ in fatalError() })
        let waiter = Task { try await waitSession.unlockBiometric() }
        let entered = await withCheckedContinuation { cont in
            DispatchQueue.global().async { cont.resume(returning: bioEntered.wait(timeout:.now() + 5) == .success) }
        }
        try check(entered)
        let waitingList = try await waitSession.call("list",[:])
        try check(waitingList["locked"] as? Bool == true && waitingList.rows("items").isEmpty)
        bioRelease.signal()
        do {
            _ = try await waiter.value
            fatalError("Cancelled concurrent biometric unlocked")
        } catch Failure.cancelled {}
        do {
            _ = try await bioSession.unlockBiometric()
            fatalError("Cancelled biometric unlocked")
        } catch Failure.cancelled {}
        let stillLocked = try await bioSession.call("list",[:])
        try check(stillLocked["locked"] as? Bool == true && stillLocked.rows("items").isEmpty)
        shouldCancel = false
        let openedEpoch = try await bioSession.unlockBiometric()
        let openList = try await bioSession.call("list",[:])
        try check(openList["locked"] as? Bool == false)
        await bioSession.lock(ifVaultEpoch:openedEpoch + 99)
        let stillOpenList = try await bioSession.call("list",[:])
        try check(stillOpenList["locked"] as? Bool == false)
        await bioSession.lock(ifVaultEpoch:openedEpoch)
        let relockedList = try await bioSession.call("list",[:])
        try check(relockedList["locked"] as? Bool == true)
        // Verify Secure Note, Card, Identity, and Login create/edit/copy mappings.
        let noteRaw = try vault.encode(["type":2,"name":"Note fixture","notes":"Secret note body"])
        try check(noteRaw["type"] as? Int == 2 && noteRaw.obj("secureNote")["type"] as? Int == 0 && noteRaw["login"] == nil)
        var noteCipher = noteRaw
        noteCipher["id"] = UUID().uuidString
        noteCipher["revisionDate"] = "r1"
        let noteItem = try Item(noteCipher,user:key,orgs:[:])
        try check(noteItem.summary["type"] as? Int == 2 && noteItem.summary["notes"] == nil && noteItem.detail().str("notes") == "Secret note body")
        let cardRaw = try vault.encode(["type":3,"name":"Card fixture","card":["cardholderName":"Test Card","brand":"Visa","number":"4111111111111111","expMonth":"04","expYear":"2028","code":"123"],"notes":"Card note"])
        try check(cardRaw["type"] as? Int == 3 && cardRaw.obj("card")["cardholderName"] != nil)
        var cardCipher = cardRaw
        cardCipher["id"] = UUID().uuidString
        cardCipher["revisionDate"] = "r1"
        let cardItem = try Item(cardCipher,user:key,orgs:[:])
        try check(cardItem.summary["type"] as? Int == 3 && cardItem.detail().obj("card").str("brand") == "Visa" && cardItem.detail().obj("card").str("number") == "4111111111111111" && cardItem.detail().str("notes") == "Card note")
        let idRaw = try vault.encode(["type":4,"name":"Identity fixture","identity":["firstName":"Ann","lastName":"Lee","email":"ann@example.org","licenseNumber":"ABC123"],"notes":"ID note"])
        try check(idRaw["type"] as? Int == 4 && idRaw.obj("identity")["firstName"] != nil)
        var idCipher = idRaw
        idCipher["id"] = UUID().uuidString
        idCipher["revisionDate"] = "r1"
        let idItem = try Item(idCipher,user:key,orgs:[:])
        try check(idItem.summary["type"] as? Int == 4 && idItem.detail().obj("identity").str("email") == "ann@example.org" && idItem.detail().obj("identity").str("licenseNumber") == "ABC123" && idItem.detail().str("notes") == "ID note")
        // Session save/detail/sync/copy round-trip for a newly created Secure Note.
        var noteCopied = ""
        let noteDir = folder.appendingPathComponent("note-" + UUID().uuidString)
        var savedSync = fixture.obj("sync")
        let noteServer = try Server("https://vault.example.org") { req in
            try client(req)
            switch req.url?.path {
            case "/api/sync": return (200, savedSync)
            case "/api/ciphers":
                var created = try req.httpBody!.object()
                created["id"] = UUID().uuidString
                created["revisionDate"] = "r1"
                savedSync["ciphers"] = savedSync.rows("ciphers") + [created]
                return (201, created)
            case let p? where p.hasPrefix("/api/ciphers/"):
                let cid = String(p.dropFirst("/api/ciphers/".count))
                var updated = try req.httpBody!.object()
                updated["id"] = cid
                updated["revisionDate"] = "r2"
                savedSync["ciphers"] = savedSync.rows("ciphers").filter { $0.str("id") != cid } + [updated]
                return (200, updated)
            default: throw Failure.network
            }
        }
        let noteStorage = Storage(folder:noteDir,key:SymmetricKey(size:.bits256),readBiometric:{ _, _ in pair.1.bytes },enroll:{_,_ in})
        try FileManager.default.createDirectory(at:noteDir,withIntermediateDirectories:false)
        var noteState = pair.0
        try noteStorage.commit(&noteState,replacing:nil)
        let noteSession = Session(storage:{noteStorage},transport:noteServer.send,publish:{ _ in },prompt:{ _ in password },copy:{ noteCopied = $0 })
        _ = try await noteSession.unlockBiometric()
        let createdNote = try await noteSession.call("save",["item":["type":2,"name":"Meeting note","notes":"Line 1\nLine 2"]])
        let noteId = try createdNote.required("id")
        let syncAfterCreate = try await noteSession.call("sync",[:])
        try check(syncAfterCreate.isEmpty)
        let noteDetail = try await noteSession.call("detail",["id":noteId])
        try check(noteDetail["type"] as? Int == 2 && noteDetail["password"] == nil && noteDetail["login"] == nil && noteDetail.str("notes") == "Line 1\nLine 2")
        _ = try await noteSession.call("copy",["id":noteId,"field":"notes"])
        try check(noteCopied == "Line 1\nLine 2")
        _ = try await noteSession.call("save",["item":["id":noteId,"type":2,"revision":"r1","name":"Meeting note updated","notes":"Updated body"]])
        let noteUpdated = try await noteSession.call("detail",["id":noteId])
        try check(noteUpdated.str("name") == "Meeting note updated" && noteUpdated.str("notes") == "Updated body")
        // Session totp action: live code + remaining seconds + period, reprompt enforcement,
        // missing/unknown/codeless rejection, and locked rejection.
        let totpDir = folder.appendingPathComponent("totp-" + UUID().uuidString)
        try FileManager.default.createDirectory(at:totpDir,withIntermediateDirectories:false)
        let totpStorage = Storage(folder:totpDir,key:SymmetricKey(size:.bits256),readBiometric:{ _, _ in pair.1.bytes },enroll:{_,_ in})
        var totpState = pair.0
        var openTotp = try vault.encode(["name":"Open OTP","username":"u@example.org","password":"example-only-pw","totp":"otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=60"])
        let openTotpId = UUID().uuidString
        openTotp["id"] = openTotpId
        var guardedTotp = try vault.encode(["name":"Guarded OTP","username":"g@example.org","password":"example-only-pw","totp":"JBSWY3DPEHPK3PXP"])
        let guardedTotpId = UUID().uuidString
        guardedTotp["id"] = guardedTotpId
        guardedTotp["reprompt"] = 1
        var noTotp = try vault.encode(["name":"No OTP","username":"n@example.org","password":"example-only-pw"])
        let noTotpId = UUID().uuidString
        noTotp["id"] = noTotpId
        totpState.sync = try (["profile":fixture.obj("sync").obj("profile"),"ciphers":[openTotp,guardedTotp,noTotp]] as Object).json()
        try totpStorage.commit(&totpState,replacing:nil)
        var promptReply = "wrong-password"
        var promptCount = 0
        let totpSession = Session(storage:{totpStorage},transport:noteServer.send,publish:{ _ in },prompt:{ _ in
            promptCount += 1
            return promptReply
        },copy:{ _ in })
        // Locked vault rejects totp.
        do {
            _ = try await totpSession.call("totp",["id":openTotpId])
            fatalError("Locked session returned TOTP")
        } catch Failure.locked {}
        _ = try await totpSession.unlockBiometric()
        // Valid item returns code, left and period.
        let openResult = try await totpSession.call("totp",["id":openTotpId])
        let openCode = openResult.str("code")
        let openLeft = openResult["left"] as? Int ?? 0
        let openPeriod = openResult["period"] as? Int ?? 0
        try check(openCode.count == 6 && openCode.allSatisfy(\.isNumber) && (1...60).contains(openLeft) && openPeriod == 60)
        // Missing id, unknown id and item without totp are rejected.
        do {
            _ = try await totpSession.call("totp",[:])
            fatalError("Missing id accepted for totp")
        } catch Failure.invalid {}
        do {
            _ = try await totpSession.call("totp",["id":UUID().uuidString])
            fatalError("Unknown id accepted for totp")
        } catch Failure.changed {}
        do {
            _ = try await totpSession.call("totp",["id":noTotpId])
            fatalError("Item without totp accepted")
        } catch Failure.invalid {}
        // Reprompt item rejects wrong master password, then accepts the right one and caches the grant.
        do {
            _ = try await totpSession.call("totp",["id":guardedTotpId])
            fatalError("Wrong reprompt password returned TOTP")
        } catch Failure.authentication {}
        try check(promptCount == 1)
        promptReply = password
        let guardedResult = try await totpSession.call("totp",["id":guardedTotpId])
        try check(guardedResult.str("code").count == 6 && (1...30).contains(guardedResult["left"] as? Int ?? 0) && guardedResult["period"] as? Int == 30 && promptCount == 2)
        let guardedAgain = try await totpSession.call("totp",["id":guardedTotpId])
        try check(guardedAgain.str("code").count == 6 && promptCount == 2)
        await totpSession.lock()
        do {
            _ = try await totpSession.call("totp",["id":openTotpId])
            fatalError("Relocked session returned TOTP")
        } catch Failure.locked {}
        print("TOTP details, rollover, and Session totp checks passed")
        // Delete vault items (Secure Note & Login): soft-delete PUT /ciphers/<id>/delete,
        // read-only rejection, reprompt enforcement, unknown-id rejection, locked rejection,
        // persisted snapshot update, and AutoFill identity republish.
        let delDir = folder.appendingPathComponent("del-" + UUID().uuidString)
        try FileManager.default.createDirectory(at:delDir,withIntermediateDirectories:false)
        let delStorage = Storage(folder:delDir,key:SymmetricKey(size:.bits256),readBiometric:{ _, _ in pair.1.bytes },enroll:{_,_ in})
        var delState = pair.0
        var delNote = try vault.encode(["type":2,"name":"Temp note","notes":"Delete me"])
        let delNoteId = UUID().uuidString
        delNote["id"] = delNoteId
        var delLogin = try vault.encode(["name":"Temp login","username":"u@example.org","password":"example-only-pw","uris":["https://del.example.org"]])
        let delLoginId = UUID().uuidString
        delLogin["id"] = delLoginId
        var delReadOnly = try vault.encode(["name":"Org read-only","username":"ro@example.org","password":"example-only-pw","uris":["https://ro.example.org"]])
        let delReadOnlyId = UUID().uuidString
        delReadOnly["id"] = delReadOnlyId
        delReadOnly["edit"] = false
        var delGuarded = try vault.encode(["type":2,"name":"Guarded note","notes":"Need password"])
        let delGuardedId = UUID().uuidString
        delGuarded["id"] = delGuardedId
        delGuarded["reprompt"] = 1
        delState.sync = try (["profile":fixture.obj("sync").obj("profile"),"ciphers":[delNote,delLogin,delReadOnly,delGuarded]] as Object).json()
        try delStorage.commit(&delState,replacing:nil)
        var deletedPaths = [String]()
        let delServer = try Server("https://vault.example.org") { req in
            try client(req)
            if req.httpMethod == "PUT", let path = req.url?.path, path.hasPrefix("/api/ciphers/"), path.hasSuffix("/delete") {
                deletedPaths.append(path)
                return (200,[:])
            }
            // Ward reads the item before it writes, and again when the answer is empty.
            if req.httpMethod == "GET", var item = [delNote,delLogin,delReadOnly,delGuarded].first(where:{ req.url?.path == "/api/ciphers/" + $0.str("id") }) {
                if deletedPaths.contains("/api/ciphers/" + item.str("id") + "/delete") { item["deletedDate"] = "2026-12-30T12:00:00.000000Z" }
                return (200,item)
            }
            return (404,[:])
        }
        var delPromptReply = "wrong-password"
        var delPromptCalls = 0
        var publishedCounts = [Int]()
        let delSession = Session(storage:{delStorage},transport:delServer.send,publish:{ publishedCounts.append($0.identities().count) },prompt:{ _ in
            delPromptCalls += 1
            return delPromptReply
        },copy:{ _ in })
        // Locked session rejects delete.
        do {
            _ = try await delSession.call("delete",["id":delNoteId])
            fatalError("Locked session deleted item")
        } catch Failure.locked {}
        _ = try await delSession.unlockBiometric()
        try check(publishedCounts == [2]) // Temp login + Org read-only
        // Unknown id and missing id rejected without calling server.
        do {
            _ = try await delSession.call("delete",[:])
            fatalError("Missing id accepted for delete")
        } catch Failure.invalid {}
        do {
            _ = try await delSession.call("delete",["id":UUID().uuidString])
            fatalError("Unknown id accepted for delete")
        } catch Failure.changed {}
        // Read-only org cipher rejected without prompting or calling server.
        do {
            _ = try await delSession.call("delete",["id":delReadOnlyId])
            fatalError("Read-only item deleted")
        } catch Failure.unsupported {}
        try check(deletedPaths.isEmpty && delPromptCalls == 0)
        // Reprompt item rejects wrong password without calling server, then succeeds with right password.
        do {
            _ = try await delSession.call("delete",["id":delGuardedId])
            fatalError("Wrong reprompt password deleted item")
        } catch Failure.authentication {}
        try check(delPromptCalls == 1 && deletedPaths.isEmpty)
        delPromptReply = password
        let delGuardedRes = try await delSession.call("delete",["id":delGuardedId])
        try check(delGuardedRes.str("deleted") == delGuardedId && delPromptCalls == 2 && deletedPaths == ["/api/ciphers/\(delGuardedId)/delete"])
        // Delete Secure Note.
        let delNoteRes = try await delSession.call("delete",["id":delNoteId])
        try check(delNoteRes.str("deleted") == delNoteId && deletedPaths.last == "/api/ciphers/\(delNoteId)/delete")
        // Delete Login and confirm AutoFill identities republished without it.
        let delLoginRes = try await delSession.call("delete",["id":delLoginId])
        try check(delLoginRes.str("deleted") == delLoginId && deletedPaths.last == "/api/ciphers/\(delLoginId)/delete")
        try check(publishedCounts.last == 1) // Only read-only login remains
        let remainingList = try await delSession.call("list",[:])
        try check(remainingList.rows("items").count == 1 && remainingList.rows("items")[0].str("id") == delReadOnlyId)
        // Reloaded snapshot from storage also omits deleted items.
        let persistedAfterDelete = try Vault(try delStorage.read()!, pair.1)
        try check(persistedAfterDelete.items.count == 1 && persistedAfterDelete.items[0].id == delReadOnlyId)
        await delSession.lock()
        do {
            _ = try await delSession.call("delete",["id":delReadOnlyId])
            fatalError("Relocked session deleted item")
        } catch Failure.locked {}
        print("Cipher delete (note, login, reprompt, read-only, unknown, locked, republish) passed")
        // Archive: PUT /ciphers/<id>/archive and /unarchive; out of AutoFill, the finder and fills; an edit keeps archivedDate.
        do {
            let dir = folder.appendingPathComponent("arch-" + UUID().uuidString)
            try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:false)
            let box = Storage(folder:dir,key:SymmetricKey(size:.bits256),readBiometric:{ _, _ in pair.1.bytes },enroll:{_,_ in})
            var state = pair.0
            var login = try vault.encode(["name":"Old login","username":"a@example.org","password":"example-only-pw","totp":"JBSWY3DPEHPK3PXP","uris":["https://arch.example.org"]])
            let loginId = UUID().uuidString
            login["id"] = loginId
            login["edit"] = false // a read-only shared item can be archived: archiving is per user
            login["revisionDate"] = "2026-01-01T00:00:00.000000Z"
            state.sync = try (["profile":fixture.obj("sync").obj("profile"),"ciphers":[login]] as Object).json()
            try box.commit(&state,replacing:nil)
            var paths = [String]()
            var current = login
            let stamp = "2026-12-30T12:00:00.000000Z"
            let server = try Server("https://vault.example.org") { req in
                try client(req)
                let path = req.url?.path ?? ""
                if req.httpMethod == "PUT", path.hasSuffix("/archive") || path.hasSuffix("/unarchive") {
                    paths.append(path)
                    current["archivedDate"] = path.hasSuffix("/archive") ? stamp as Any : NSNull()
                    return (200,current)
                }
                if req.httpMethod == "GET", path == "/api/ciphers/" + loginId { return (200,current) }
                return (404,[:])
            }
            var published = [Int]()
            let session = Session(storage:{box},transport:server.send,publish:{ published.append($0.identities().count) },prompt:{ _ in password },copy:{ _ in })
            _ = try await session.unlockBiometric()
            try check(published == [2]) // password and one-time code
            _ = try await session.call("archive",["id":loginId])
            try check(paths == ["/api/ciphers/\(loginId)/archive"] && published.last == 0)
            let listed = try await session.call("list",[:])
            try check(listed["archive"] as? Bool == true && listed.rows("items")[0].str("archivedDate") == stamp)
            let kept = try Vault(try box.read()!,pair.1)
            let page = try Site("https://arch.example.org")
            try check(kept.items.count == 1 && kept.active.isEmpty && kept.identities().isEmpty)
            try check(kept.candidates([page],code:false).isEmpty && kept.candidates([page],code:true).isEmpty)
            try check(!kept.items[0].matches(page))
            do {
                _ = try kept.items[0].fill(page,mode:"form")
                fatalError("Archived login filled")
            } catch Failure.invalid {}
            var editable = login
            editable["edit"] = true
            editable["archivedDate"] = stamp
            var open = state
            open.sync = try (["profile":fixture.obj("sync").obj("profile"),"ciphers":[editable]] as Object).json()
            let saved = try Vault(open,pair.1).encode(["id":loginId,"revision":"2026-01-01T00:00:00.000000Z","password":"changed-example-pw"])
            try check(saved.str("archivedDate") == stamp)
            _ = try await session.call("unarchive",["id":loginId])
            try check(paths.last == "/api/ciphers/\(loginId)/unarchive" && published.last == 2)
            try check(try Vault(try box.read()!,pair.1).active.count == 1)
        }
        print("Cipher archive (archive, unarchive, read-only, AutoFill and fill exclusion, edit keeps archivedDate) passed")
        // Full-screen iPhone Duo layout math across all 5 device shapes + left-rail landscape + iOS < 27.1 fallbacks.
        let phone = DuoLayout(width:390,height:844,top:59,right:0,bottom:34,left:0,
                              occlusions:[DuoLayout.Box(minX:132,minY:11,maxX:258,maxY:48)])
        try check(phone.railSide == "" && phone.railWidth == 0 && phone.railTop == 0 && phone.railBottom == 0
                  && phone.bandLift == 0 && phone.bandTrailing == 0)
        let closedPortrait = DuoLayout(width:466,height:678,top:0,right:84,bottom:34,left:0,
                                       occlusions:[DuoLayout.Box(minX:382,minY:0,maxX:466,maxY:174)])
        try check(closedPortrait.railSide == "right" && closedPortrait.railWidth == 84
                  && closedPortrait.railTop == 190 && closedPortrait.railBottom == 34
                  && closedPortrait.bandLift == 0 && closedPortrait.bandTrailing == 0)
        let closedLandscape = DuoLayout(width:678,height:466,top:0,right:84,bottom:34,left:0,
                                        occlusions:[DuoLayout.Box(minX:594,minY:384,maxX:678,maxY:466)])
        try check(closedLandscape.railSide == "right" && closedLandscape.railWidth == 84
                  && closedLandscape.railTop == 8 && closedLandscape.railBottom == 86
                  && closedLandscape.bandLift == 0 && closedLandscape.bandTrailing == 0)
        let closedLandscapeLeft = DuoLayout(width:678,height:466,top:0,right:0,bottom:34,left:84,
                                            occlusions:[DuoLayout.Box(minX:0,minY:384,maxX:84,maxY:466)])
        try check(closedLandscapeLeft.railSide == "left" && closedLandscapeLeft.railWidth == 84
                  && closedLandscapeLeft.railTop == 8 && closedLandscapeLeft.railBottom == 86)
        let openPortrait = DuoLayout(width:669,height:951,top:82,right:0,bottom:34,left:0,
                                     occlusions:[DuoLayout.Box(minX:525,minY:0,maxX:669,maxY:82)])
        try check(openPortrait.railSide == "" && openPortrait.railWidth == 0
                  && openPortrait.bandLift == 54 && openPortrait.bandTrailing == 144)
        let openLandscape = DuoLayout(width:951,height:669,top:0,right:84,bottom:34,left:0,
                                      occlusions:[DuoLayout.Box(minX:867,minY:0,maxX:951,maxY:124)])
        try check(openLandscape.railSide == "right" && openLandscape.railWidth == 84
                  && openLandscape.railTop == 140 && openLandscape.railBottom == 34
                  && openLandscape.bandLift == 0 && openLandscape.bandTrailing == 0)
        // Fallbacks when iOS < 27.1 supplies no occlusion boxes.
        let closedPortraitFallback = DuoLayout(width:466,height:678,top:0,right:84,bottom:34,left:0)
        try check(closedPortraitFallback == closedPortrait)
        let closedLandscapeFallback = DuoLayout(width:678,height:466,top:0,right:84,bottom:34,left:0)
        try check(closedLandscapeFallback == closedLandscape)
        let openPortraitFallback = DuoLayout(width:669,height:951,top:82,right:0,bottom:34,left:0)
        try check(openPortraitFallback == openPortrait)
        let openLandscapeFallback = DuoLayout(width:951,height:669,top:0,right:84,bottom:34,left:0)
        try check(openLandscapeFallback == openLandscape)
        let phoneLandscape = DuoLayout(width:844,height:390,top:0,right:59,bottom:21,left:59)
        try check(phoneLandscape.railSide == "" && phoneLandscape.railWidth == 0 && phoneLandscape.bandLift == 0)
        print("Duo layout checks passed across all 5 shapes and fallbacks")
        // AutoFill identity publish retries cleanly after a disabled-store failure, preserves
        // call ordering, skips disallowed items, and survives a malformed passkey record.
        let afDir = folder.appendingPathComponent("af-" + UUID().uuidString)
        try FileManager.default.createDirectory(at:afDir,withIntermediateDirectories:false)
        let afStorage = Storage(folder:afDir,key:SymmetricKey(size:.bits256),readBiometric:{ _, _ in pair.1.bytes },enroll:{_,_ in})
        var afState = pair.0
        var afLogin = try vault.encode(["name":"Bank","username":"demo@example.org","password":"example-only-password","uris":["https://example.org"]])
        afLogin["id"] = UUID().uuidString
        var afReprompt = try vault.encode(["name":"Guarded","username":"g@example.org","password":"example-only-guarded","uris":["https://guarded.example.org"]])
        afReprompt["id"] = UUID().uuidString
        afReprompt["reprompt"] = 1
        var afBadKey = try vault.encode(["name":"BadKey","username":"bk@example.org","password":"example-only-badkey","uris":["https://badkey.example.org"]])
        afBadKey["id"] = UUID().uuidString
        afBadKey["login"] = afBadKey.obj("login").merging(["fido2Credentials":[["credentialId":"not-a-guid","rpId":"badkey.example.org","userHandle":"AQID","userName":"bk@example.org"]]]) { _, new in new }
        afState.sync = try (["profile":fixture.obj("sync").obj("profile"),"ciphers":[afLogin,afReprompt,afBadKey]] as Object).json()
        try afStorage.commit(&afState,replacing:nil)
        final class FakeIdentityStore: IdentityStore, @unchecked Sendable {
            private let lock = NSLock()
            var failFirst = true
            var calls = [Int]()
            var delayFirst = false
            func replace(_ identities: [any ASCredentialIdentity]) async throws {
                let n: Int = lock.withLock {
                    let count = calls.count
                    calls.append(identities.count)
                    return count
                }
                if n == 0 && delayFirst { try await Task.sleep(for:.milliseconds(40)) }
                if n == 0 && failFirst {
                    throw NSError(domain:ASCredentialIdentityStoreErrorDomain,code:ASCredentialIdentityStoreError.storeDisabled.rawValue)
                }
            }
            func snapshot() -> [Int] { lock.withLock { calls } }
        }
        let fakeStore = FakeIdentityStore()
        let publisher = Publisher(fakeStore)
        let afVault = try Vault(afState,pair.1)
        let ids = afVault.identities()
        try check(ids.count == 2) // Bank + BadKey login; Guarded (reprompt=1) excluded; malformed passkey skipped.
        let firstPublish = await publisher.publish(afVault).value
        try check(!firstPublish)
        let secondPublish = await publisher.publish(afVault).value
        try check(secondPublish && fakeStore.snapshot() == [2,2])
        // Ordering: slower earlier publish completes before newer vault's publish replaces it.
        let orderStore = FakeIdentityStore()
        orderStore.failFirst = false
        orderStore.delayFirst = true
        let orderPublisher = Publisher(orderStore)
        var newerState = afState
        newerState.sync = try (["profile":fixture.obj("sync").obj("profile"),"ciphers":[afLogin]] as Object).json()
        let newerVault = try Vault(newerState,pair.1)
        let p1 = orderPublisher.publish(afVault)
        let p2 = orderPublisher.publish(newerVault)
        let r1 = await p1.value
        let r2 = await p2.value
        try check(r1 && r2 && orderStore.snapshot() == [2,1])
        // Picking by hand: matches lead, other logins follow with their saved site.
        // Reprompt, code-less, password-less and non-login items never show.
        func service(_ id: String, _ type: ASCredentialServiceIdentifier.IdentifierType) -> Site? { ASCredentialServiceIdentifier(identifier:id,type:type).site }
        var shelf = [Object]()
        for (name,user,uris,totp) in [("Zebra news","reader@example.org",["https://substack.com/sign-in"],"JBSWY3DPEHPK3PXP"),
                                      ("Café Köln","ann@example.org",["https://cafe.example.net:8443/a","shop.example.net"],""),
                                      ("Author","writer@example.org",["https://pub.substack.com"],""),("No site","loose",[],"")] as [(String,String,[String],String)] {
            var login = try vault.encode(["name":name,"username":user,"password":"example-only-"+name,"totp":totp,"uris":uris])
            login["id"] = UUID().uuidString
            shelf.append(login)
        }
        for change in [["reprompt":1],["viewPassword":false],["login":shelf[0].obj("login").filter { $0.key != "password" && $0.key != "totp" }]] as [Object] {
            shelf.append(shelf[0].merging(change.merging(["id":UUID().uuidString]) { $1 }) { $1 })
        }
        var shelfState = afState
        shelfState.sync = try (["profile":fixture.obj("sync").obj("profile"),"ciphers":shelf] as Object).json()
        let shelfVault = try Vault(shelfState,pair.1)
        func offered(_ sites: [Site], code: Bool = false) -> [String] {
            shelfVault.candidates(sites,code:code).map { ($0.match ? "+" : "")+$0.item.summary.str("name") }
        }
        // The app's domain, its web page, a subdomain, any case: all the same login.
        for id in ["substack.com","Substack.com","www.substack.com","substack.com."] {
            try check(offered([service(id,.domain)!]) == ["+Author","+Zebra news","Café Köln","No site"])
        }
        for id in ["https://substack.com/sign-in","substack.com"] {
            try check(offered([service(id,.URL)!]).prefix(2) == ["+Author","+Zebra news"])
        }
        try check(service("bücher.de",.domain)?.matches("https://bücher.de",mode:nil) == true)
        for id in ["","substack.com/x","substack.com:8443","a@substack.com","sub stack.com"] { try check(service(id,.domain) == nil) }
        try check(service("http://substack.com",.URL) == nil)
        // No identifier, or an unknown site: nothing matches, everything is still there.
        try check(offered([]) == ["Author","Café Köln","No site","Zebra news"] && offered([Site("https://evilsubstack.com")]) == offered([]))
        try check(offered([],code:true) == ["Zebra news"] && offered([Site("https://substack.com")],code:true) == ["+Zebra news"])
        try check(shelfVault.candidates([],code:false).map(\.sites) == [["pub.substack.com"],["cafe.example.net:8443","shop.example.net"],[],["substack.com"]])
        let rows = Finder(shelfVault.candidates([],code:false).map { [$0.item.summary.str("name"),$0.item.summary.str("username")]+$0.sites })
        try check(rows.find("  ").count == 4 && rows.find("CAFE koln") == [1] && rows.find("substack") == [0,3] && rows.find("substack reader") == [3])
        try check(rows.find("loose") == [2] && rows.find("8443") == [1] && rows.find("password").isEmpty && rows.find("nothing here").isEmpty)
        let many = Finder((0..<2000).map { ["Login \($0)","person\($0)@example.org","site\($0).example.com"] })
        let started = DispatchTime.now().uptimeNanoseconds
        try check(many.find("site1999 person") == [1999])
        print("Manual pick checks passed. 2,000-login search ms",Double(DispatchTime.now().uptimeNanoseconds-started)/1e6)
        // Session.republish() republishes only while open, unexpired, and current.
        var republished = 0
        let repubSession = Session(storage:{afStorage},transport:noteServer.send,publish:{ _ in republished += 1 },prompt:{ _ in password },copy:{ _ in })
        await repubSession.republish()
        try check(republished == 0)
        _ = try await repubSession.unlockBiometric()
        try check(republished == 1)
        await repubSession.republish()
        try check(republished == 2)
        await repubSession.lock()
        await repubSession.republish()
        try check(republished == 2)
        print("AutoFill publisher retry, ordering, filtering, and republish checks passed")
        print("Unlock lifecycle, biometric cancel/retry, and note round-trip passed")
        print("Synthetic native flow passed")
    }
}
