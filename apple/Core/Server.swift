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
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = 25
        return URLSession(configuration: config, delegate: Direct(), delegateQueue: nil)
    }()
    init(_ address: String, transport: Transport? = nil) throws {
        guard let u = URL(string: address), u.scheme == "https", let host = u.host, !host.isEmpty,
              u.user == nil, u.password == nil, u.query == nil, u.fragment == nil, u.path == "/" || u.path.isEmpty else { throw Failure.invalid }
        origin = "https://" + host.lowercased() + (u.port.map { ":\($0)" } ?? "")
        if ["https://vault.bitwarden.com", "https://vault.bitwarden.eu"].contains(origin) {
            api = origin.replacingOccurrences(of: "vault.", with: "api.")
            identity = origin.replacingOccurrences(of: "vault.", with: "identity.")
        } else { api = origin + "/api"; identity = origin + "/identity" }
        send = transport ?? { request in
            let (data, response) = try await Self.session.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw Failure.network }
            return (http.statusCode, (try? data.object()) ?? [:])
        }
    }
    func post(_ path: String, _ obj: Object, form: Bool = false, email: String? = nil) async throws -> (Int,Object) {
        guard let url = URL(string: path) else { throw Failure.invalid }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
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
        for base in [identity, api] {
            let (status, json) = try await post(base + "/accounts/prelogin", ["email":email])
            if status == 200 { return try JSONDecoder().decode(KDF.self, from: json.json()) }
        }
        throw Failure.network
    }
    func request(_ path: String, tokens: inout Data, method: String = "GET", body: Object? = nil) async throws -> Object {
        guard let url = URL(string: api + path) else { throw Failure.invalid }
        var req = URLRequest(url: url)
        req.httpMethod = method
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try body.json()
        }
        for attempt in 0...1 {
            try Task.checkCancellation()
            let t = try tokens.object()
            req.setValue("Bearer " + (try t.required("access_token")), forHTTPHeaderField: "Authorization")
            let (status, obj) = try await send(req)
            if (200..<300).contains(status) { return obj }
            if status == 409 { throw Failure.conflict }
            guard status == 401, attempt == 0 else { throw Failure.network }
            let (code, fresh) = try await post(identity + "/connect/token",
                ["grant_type":"refresh_token", "client_id":"mobile","refresh_token":try t.required("refresh_token")], form:true)
            guard code == 200 else { throw Failure.authentication }
            tokens = try Self.tokenPair(fresh.merging(["refresh_token":try t.required("refresh_token")]) { value,_ in value })
        }
        throw Failure.authentication
    }
    static func tokenPair(_ json: Object) throws -> Data {
        try ["access_token":json.required("access_token"), "refresh_token":json.required("refresh_token")].json()
    }
}

final class Login {
    let server: Server, email: String, device: String, kdf: KDF, master: VaultKey, hash: String
    private(set) var providers: [Int] = []
    private(set) var challenge = UUID().uuidString
    let deadline = ContinuousClock.now.advanced(by: .seconds(120))
    init(server: Server, email: String, password: String, previous: Snapshot?) async throws {
        self.server = server
        self.email = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let p = previous, p.email != self.email || p.server != server.origin { throw Failure.changed }
        device = previous?.device ?? UUID().uuidString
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
            let offered = json.obj("TwoFactorProviders2").merging(json.obj("twoFactorProviders2")) { a,_ in a }
            let first = providers.isEmpty
            if !offered.isEmpty { providers = [0,1,3].filter { offered[String($0)] != nil } }
            if String(describing: json).lowercased().contains("new device") { providers = [-1] }
            guard !providers.isEmpty, status == 400 else { throw Failure.rejected }
            if first && providers.contains(1) {
                let (code,_) = try await server.post(server.api + "/two-factor/send-email-login", ["email":email,"masterPasswordHash":hash,"deviceIdentifier":device])
                if code != 200 { providers.removeAll { $0 == 1 } }
                if providers.isEmpty { throw Failure.network }
            }
            challenge = UUID().uuidString
            return nil
        }
        let wrapped = json["Key"] as? String ?? json.str("key")
        let key = try VaultKey(master.decrypt(wrapped))
        var tokens = try Server.tokenPair(json)
        let sync = try await server.request("/sync?excludeDomains=true", tokens:&tokens)
        try validateSync(sync, wrapped:wrapped)
        return try (Snapshot(account:UUID(), server:server.origin, email:email, device:device, protectedKey:wrapped,
                             kdf:kdf, passwordAt:Date(), tokens:key.encrypt(tokens), sync:sync.json()), key)
    }
}

func validateSync(_ sync: Object, wrapped: String) throws {
    guard sync["ciphers"] is [Object], !sync.obj("profile").str("id").isEmpty,
          sync.obj("profile").str("key") == wrapped else { throw Failure.changed }
}
