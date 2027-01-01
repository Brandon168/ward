import Foundation

// Redirects must never carry credentials to a second origin.
private final class Direct: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
struct Server {
    let origin, api, identity: String
    typealias Transport = (URLRequest) async throws -> (Int, Object)
    let send: Transport
    private let uploadFile: (URLRequest,URL) async throws -> (Int,Object)
    // Vaultwarden 1.37.5 rejects requests without the client headers
    // (version_header_missing), so every call carries them.
    private static let clientHeaders = ["Device-Type": "1", "Bitwarden-Client-Name": "mobile",
                                        "Bitwarden-Client-Version": "2026.12.0"]
    private static func stamp(_ req: inout URLRequest) {
        for (name, value) in clientHeaders { req.setValue(value, forHTTPHeaderField: name) }
    }
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = 25
        return URLSession(configuration: config, delegate: Direct(), delegateQueue: nil)
    }()
    init(_ address: String, transport: Transport? = nil) throws {
        // Accept what people type: a bare host gets https://, and spaces or a
        // trailing slash are trimmed. Only HTTPS is ever allowed.
        var clean = address.trimmingCharacters(in: .whitespacesAndNewlines)
        if clean.range(of: "://") == nil { clean = "https://" + clean }
        while clean.hasSuffix("/") { clean.removeLast() }
        guard let u = URL(string: clean), u.scheme?.lowercased() == "https", let host = u.host, !host.isEmpty,
              u.user == nil, u.password == nil, u.query == nil, u.fragment == nil, u.path == "/" || u.path.isEmpty else {
            wardAuth.error("server address rejected")
            throw Failure.address
        }
        origin = "https://" + host.lowercased() + (u.port.map { ":\($0)" } ?? "")
        if ["https://vault.bitwarden.com", "https://vault.bitwarden.eu"].contains(origin) {
            api = origin.replacingOccurrences(of: "vault.", with: "api.")
            identity = origin.replacingOccurrences(of: "vault.", with: "identity.")
        } else { api = origin + "/api"; identity = origin + "/identity" }
        uploadFile = { request, url in
            if let transport {
                var fixture = request
                fixture.httpBodyStream = InputStream(url:url)
                return try await transport(fixture)
            }
            let (data,response) = try await Self.session.upload(for:request,fromFile:url)
            guard let http = response as? HTTPURLResponse else { throw Failure.network }
            return (http.statusCode,(try? data.object()) ?? [:])
        }
        send = transport ?? { request in
            do {
                let (data, response) = try await Self.session.data(for: request)
                guard let http = response as? HTTPURLResponse else { throw Failure.network }
                return (http.statusCode, (try? data.object()) ?? [:])
            } catch let error as Failure { throw error } catch {
                // URLError codes (DNS, TLS, timeout) are not secret.
                wardAuth.error("transport failed: \(Int((error as NSError).code), privacy: .public)")
                throw Failure.network
            }
        }
    }
    func post(_ path: String, _ obj: Object, form: Bool = false, email: String? = nil) async throws -> (Int,Object) {
        guard let url = URL(string: path) else { throw Failure.invalid }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        Self.stamp(&req)
        if let email { req.setValue(Data(email.utf8).url64, forHTTPHeaderField: "Auth-Email") }
        if form {
            req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
            func escape(_ s: String) -> String { s.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "" }
            req.httpBody = Data(obj.map { escape($0.key) + "=" + escape(String(describing: $0.value)) }.joined(separator: "&").utf8)
        } else {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try obj.json()
        }
        return try await send(req)
    }
    func prelogin(_ email: String) async throws -> KDF {
        var last = 0, reason = ""
        for base in [identity, api] {
            let (status, json) = try await post(base + "/accounts/prelogin", ["email":email])
            wardAuth.info("prelogin status \(status, privacy: .public)")
            if status == 200 {
                do { return try JSONDecoder().decode(KDF.self, from: json.json()) }
                catch {
                    wardAuth.error("prelogin: unexpected KDF answer")
                    throw Failure.address
                }
            }
            last = status
            reason = safeReason(json)
            if !reason.isEmpty { wardAuth.error("prelogin reason \(reason, privacy: .public)") }
        }
        throw Failure.server(last, reason)
    }
    func request(_ path: String, tokens: inout Data, method: String = "GET", body: Object? = nil, upload: SendUpload? = nil, check: () throws -> Void = {}) async throws -> Object {
        guard let url = URL(string: api + path) else { throw Failure.invalid }
        var req = URLRequest(url: url)
        req.httpMethod = method
        Self.stamp(&req)
        if let upload {
            req.setValue("multipart/form-data; boundary=" + upload.boundary, forHTTPHeaderField:"Content-Type")
        } else if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try body.json()
        }
        for attempt in 0...1 {
            try Task.checkCancellation()
            let t = try tokens.object()
            req.setValue("Bearer " + (try t.required("access_token")), forHTTPHeaderField: "Authorization")
            try check()
            let (status, obj): (Int,Object)
            if let upload { (status,obj) = try await uploadFile(req,upload.url) }
            else { (status,obj) = try await send(req) }
            if (200..<300).contains(status) { return obj }
            if status == 409 { throw Failure.conflict }
            guard status == 401, attempt == 0 else {
                let why = safeReason(obj)
                wardAuth.error("api status \(status, privacy: .public) \(why, privacy: .public)")
                if status == 401 { throw Failure.authentication }
                throw Failure.server(status, why)
            }
            try check()
            let (code, fresh) = try await post(identity + "/connect/token",
                ["grant_type":"refresh_token", "client_id":"mobile","refresh_token":try t.required("refresh_token")], form:true)
            let why = safeReason(fresh)
            wardAuth.info("refresh status \(code, privacy: .public) \(why, privacy: .public)")
            guard code == 200 else {
                if code == 400 || code == 401 { throw Failure.authentication }
                throw Failure.server(code, why)
            }
            tokens = try Self.tokenPair(fresh.merging(["refresh_token":try t.required("refresh_token")]) { value,_ in value })
        }
        throw Failure.authentication
    }
    static func tokenPair(_ json: Object) throws -> Data {
        try ["access_token":json.required("access_token"), "refresh_token":json.required("refresh_token")].json()
    }
}

final class Login {
    let server: Server, email: String, device: String, account: UUID, kdf: KDF, master: VaultKey, hash: String
    private(set) var providers: [Int] = []
    // The security key challenge (two-step method 7), as the server sent it.
    private(set) var webauthn = ""
    private(set) var challenge = UUID().uuidString
    let deadline = ContinuousClock.now.advanced(by: .seconds(300))
    init(server: Server, email: String, password: String, previous: Snapshot?) async throws {
        self.server = server
        self.email = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let p = previous, p.email != self.email || p.server != server.origin { throw Failure.changed }
        device = previous?.device ?? UUID().uuidString
        // Signing in again is the same account: its PIN, queue and Face ID key are stored under this id.
        account = previous?.account ?? UUID()
        kdf = try await server.prelogin(self.email)
        let mk = try kdf.derive(password, email: self.email, pinned: previous?.kdf)
        master = try VaultKey(master: mk)
        hash = try KDF.pbkdf(mk, Data(password.utf8), 1).base64EncodedString()
    }
    func finish(_ continuation: Object? = nil) async throws -> (Snapshot, VaultKey)? {
        guard ContinuousClock.now < deadline else { throw Failure.locked }
        var form: Object = ["grant_type":"password","username":email,"password":hash,"scope":"api offline_access",
                            "client_id":"mobile","deviceType":"1","deviceIdentifier":device,"deviceName":"Ward"]
        if let c = continuation {
            guard c.str("challenge") == challenge, let provider = c["provider"] as? Int, providers.contains(provider) else { throw Failure.invalid }
            let code = try c.required("code")
            if provider == -1 { form["newDeviceOtp"] = code }
            else { form["twoFactorToken"] = code; form["twoFactorProvider"] = provider }
        }
        let (status, json) = try await server.post(server.identity + "/connect/token", form, form:true, email:email)
        if status != 200 {
            // A server asking for two-step names its methods in
            // TwoFactorProviders2 (object keyed by provider id) and/or
            // TwoFactorProviders (array). Either may hold methods Ward cannot
            // finish here, such as WebAuthn (7) or Duo (2).
            let offered = json.obj("TwoFactorProviders2").merging(json.obj("twoFactorProviders2")) { a,_ in a }
            let listed = (json["TwoFactorProviders"] as? [Any] ?? json["twoFactorProviders"] as? [Any] ?? []).compactMap { $0 as? Int }
            var candidates = Set(listed)
            for key in offered.keys { if let n = Int(key) { candidates.insert(n) } }
            let said = [json.str("error_description"), json.str("error"), json.obj("ErrorModel").str("Message")]
                .joined(separator: " ").lowercased()
            let first = providers.isEmpty
            // A security key needs the server's challenge; without one Ward can't ask for it.
            let asked = offered.obj("7")
            if !asked.isEmpty, let data = try? asked.json() { webauthn = String(decoding:data,as:UTF8.self) }
            if !candidates.isEmpty { providers = [7,0,1,3].filter { candidates.contains($0) && ($0 != 7 || !webauthn.isEmpty) } }
            if said.contains("new device") || candidates.contains(-1) { providers = [-1] }
            let why = safeReason(json)
            wardAuth.notice("token status \(status, privacy: .public), methods \(candidates.count, privacy: .public), supported \(self.providers.count, privacy: .public), code \(continuation != nil, privacy: .public) \(why, privacy: .public)")
            if continuation != nil { throw Failure.twoStepCode }
            guard !providers.isEmpty else {
                if !candidates.isEmpty { throw Failure.twoStepUnsupported }
                if (status == 400 || status == 401) && said.contains("invalid_grant") { throw Failure.rejected }
                throw Failure.server(status, why)
            }
            guard status == 400 else { throw Failure.server(status, why) }
            if first && providers.contains(1) {
                let (code, sent) = try await server.post(server.api + "/two-factor/send-email-login", ["email":email,"masterPasswordHash":hash,"deviceIdentifier":device])
                wardAuth.notice("two-factor email status \(code, privacy: .public)")
                if code != 200 { providers.removeAll { $0 == 1 } }
                if providers.isEmpty { throw Failure.server(code, safeReason(sent)) }
            }
            challenge = UUID().uuidString
            return nil
        }
        let wrapped = json["Key"] as? String ?? json.str("key")
        guard !wrapped.isEmpty else {
            wardAuth.error("token ok but no vault key")
            throw Failure.server(status, "no vault key in token response")
        }
        let key: VaultKey
        do { key = try VaultKey(master.decrypt(wrapped)) } catch {
            wardAuth.error("vault key decrypt failed")
            throw Failure.decrypt
        }
        var tokens = try Server.tokenPair(json)
        let sync = try await server.request("/sync", tokens:&tokens)
        try validateSync(sync, wrapped:wrapped)
        wardAuth.info("login sync ok")
        return try (Snapshot(account:account, server:server.origin, email:email, device:device, protectedKey:wrapped,
                             kdf:kdf, passwordAt:Date(), tokens:key.encrypt(tokens), sync:sync.json()), key)
    }
}

func validateSync(_ sync: Object, wrapped: String) throws {
    guard sync["ciphers"] is [Object], !sync.obj("profile").str("id").isEmpty,
          sync.obj("profile").str("key") == wrapped else { throw Failure.changed }
}
