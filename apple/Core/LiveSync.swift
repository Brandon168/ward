import Foundation

// Live updates from Vaultwarden's notification hub, matching sync.js: a SignalR WebSocket speaking the
// MessagePack protocol. A change made anywhere else calls `onChange` once, about 1.5 s after the last frame.
// Foundation only, so it unit-tests on macOS. Nothing here logs, so the access token never reaches a log.

// Frames are varint-length-prefixed MessagePack arrays. Element 0 is the message type: 1 invocation (a change),
// 6 ping, 7 close. Sends aren't part of /sync, so Send-only ReceiveMessage updates (Types 12-14) are skipped;
// anything ambiguous still counts as a change.
enum SignalR {
    static let handshake = "{\"protocol\":\"messagepack\",\"version\":1}\u{1e}"
    static let ping = Data([0x02, 0x91, 0x06])

    // The server answers the handshake with `{}` + 0x1e, or `{"error":"..."}` + 0x1e. Anything after the
    // separator is the first binary frames. nil when this isn't a complete handshake answer.
    static func handshakeAnswer(_ data: Data) -> (accepted: Bool, rest: Data)? {
        guard let end = data.firstIndex(of: 0x1e), data.first == UInt8(ascii: "{"),
              let json = try? JSONSerialization.jsonObject(with: data[data.startIndex..<end]) as? [String: Any]
        else { return nil }
        return (json["error"] == nil, Data(data[data.index(after: end)...]))
    }

    static func hasInvocation(_ data: Data) -> Bool {
        let b = [UInt8](data)
        var i = 0
        while i < b.count {
            var length = 0, n = 0
            var byte: UInt8 = 0
            repeat {
                if i >= b.count || n == 5 { return false } // truncated or over-long varint
                byte = b[i]
                i += 1
                length += Int(byte & 0x7f) << (7 * n)
                n += 1
            } while byte & 0x80 != 0
            if length < 1 || length > b.count - i { return false } // every frame must fit in what was received
            if length >= 2 && b[i] & 0xf0 == 0x90 && b[i + 1] == 1 && !isSendOnly(b, i, i + length) { return true }
            i += length
        }
        return false
    }

    private indirect enum Value {
        case int(Int), string(String), array([Value]), map([String: Value]), other
    }

    private static func isSendOnly(_ b: [UInt8], _ start: Int, _ end: Int) -> Bool {
        var at = start
        guard case .array(let v)? = read(b, &at, end, 0), at == end, v.count == 5,
              case .int(1) = v[0], case .string("ReceiveMessage") = v[3],
              case .array(let args) = v[4], !args.isEmpty else { return false }
        return args.allSatisfy {
            if case .map(let m) = $0, case .int(let type)? = m["Type"] { return (12...14).contains(type) }
            return false
        }
    }

    // A small MessagePack reader, the same subset sync.js reads. nil on anything truncated or unknown.
    private static func read(_ b: [UInt8], _ pos: inout Int, _ end: Int, _ depth: Int) -> Value? {
        guard pos < end, depth < 32 else { return nil }
        let t = b[pos]
        pos += 1
        func number(_ bytes: Int) -> Int? {
            guard pos + bytes <= end else { return nil }
            var out = 0
            for _ in 0..<bytes {
                out = out << 8 | Int(b[pos])
                pos += 1
            }
            return out
        }
        func string(_ n: Int) -> Value? {
            guard n >= 0, pos + n <= end else { return nil }
            defer { pos += n }
            return .string(String(decoding: b[pos..<pos + n], as: UTF8.self))
        }
        func array(_ n: Int) -> Value? {
            var out: [Value] = []
            for _ in 0..<n {
                guard let v = read(b, &pos, end, depth + 1) else { return nil }
                out.append(v)
            }
            return .array(out)
        }
        func map(_ n: Int) -> Value? {
            var out: [String: Value] = [:]
            for _ in 0..<n {
                guard let k = read(b, &pos, end, depth + 1), let v = read(b, &pos, end, depth + 1) else { return nil }
                if case .string(let key) = k { out[key] = v }
            }
            return .map(out)
        }
        func skip(_ n: Int) -> Value? {
            guard pos + n <= end else { return nil }
            pos += n
            return .other
        }
        switch t {
        case 0x00...0x7f: return .int(Int(t))
        case 0x80...0x8f: return map(Int(t & 0x0f))
        case 0x90...0x9f: return array(Int(t & 0x0f))
        case 0xa0...0xbf: return string(Int(t & 0x1f))
        case 0xc0, 0xc2, 0xc3: return .other
        case 0xcc: return number(1).map { .int($0) }
        case 0xcd: return number(2).map { .int($0) }
        case 0xce: return number(4).map { .int($0) }
        case 0xd4: return skip(2)
        case 0xd5: return skip(3)
        case 0xd6: return skip(5)
        case 0xd7: return skip(9)
        case 0xd8: return skip(17)
        case 0xd9: return number(1).flatMap { string($0) }
        case 0xda: return number(2).flatMap { string($0) }
        case 0xdc: return number(2).flatMap { array($0) }
        case 0xde: return number(2).flatMap { map($0) }
        default: return nil
        }
    }
}

// Failed connects back off 1, 2, 4 ... 60 s. The extension waits minutes because a service worker has nothing
// better to do; the app only holds the socket while it is in front with an open vault, so it retries sooner.
struct Backoff: Equatable {
    var base: TimeInterval = 1
    var cap: TimeInterval = 60
    private(set) var failures = 0

    init(base: TimeInterval = 1, cap: TimeInterval = 60) {
        self.base = base
        self.cap = cap
    }
    mutating func next() -> TimeInterval {
        failures += 1
        return min(cap, base * pow(2, Double(min(failures, 30) - 1)))
    }
    mutating func reset() { failures = 0 }
}

protocol LiveSocket: Sendable {
    func send(text: String) async throws
    func send(data: Data) async throws
    func receive() async throws -> Data // text frames arrive as their UTF-8 bytes
    func close()
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    // Redirects must never carry the access token to a second origin.
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

final class URLSessionLiveSocket: LiveSocket, @unchecked Sendable {
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        return URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    }()
    private let task: URLSessionWebSocketTask

    init(_ url: URL) {
        task = Self.session.webSocketTask(with: url)
        task.resume()
    }
    func send(text: String) async throws { try await task.send(.string(text)) }
    func send(data: Data) async throws { try await task.send(.data(data)) }
    func receive() async throws -> Data {
        switch try await task.receive() {
        case .string(let text): return Data(text.utf8)
        case .data(let data): return data
        @unknown default: return Data()
        }
    }
    func close() { task.cancel(with: .goingAway, reason: nil) }
}

enum LiveSyncStatus: Equatable, Sendable { case stopped, connecting, connected, waiting, expired }

// One notification socket for the open vault. start() on unlock and on returning to the foreground,
// stop() on lock and on entering the background. After stop() returns, onChange is not called again.
actor LiveSync {
    struct Timing: Sendable {
        var ping: TimeInterval = 20
        var debounce: TimeInterval = 1.5
        var handshake: TimeInterval = 10
        var backoff = Backoff()
    }
    typealias Token = @Sendable () async throws -> String
    typealias Connect = @Sendable (URL) -> any LiveSocket

    private struct Refused: Error {}

    private(set) var status = LiveSyncStatus.stopped
    private let timing: Timing
    private let connect: Connect
    private let onChange: @Sendable () async -> Void
    private var backoff: Backoff
    private var generation = 0
    private var connected = false
    private var runner: Task<Void, Never>?
    private var debouncer: Task<Void, Never>?
    private var socket: (any LiveSocket)?

    init(timing: Timing = Timing(), connect: @escaping Connect = { URLSessionLiveSocket($0) },
         onChange: @escaping @Sendable () async -> Void) {
        self.timing = timing
        self.connect = connect
        self.onChange = onChange
        backoff = timing.backoff
    }

    // The hub for a vault's server address, as bw.urls builds it. HTTPS only.
    static func hub(server: String, token: String) throws -> URL {
        guard var parts = URLComponents(string: server), parts.scheme?.lowercased() == "https",
              let host = parts.host?.lowercased(), !host.isEmpty, parts.user == nil, parts.password == nil,
              !token.isEmpty else { throw URLError(.badURL) }
        parts.scheme = "wss"
        var path = parts.path
        while path.hasSuffix("/") { path.removeLast() }
        if host == "vault.bitwarden.com" || host == "vault.bitwarden.eu" {
            parts.host = "notifications." + host.dropFirst("vault.".count)
            parts.path = "/hub"
        } else {
            parts.path = path + "/notifications/hub"
        }
        // URLQueryItem leaves "+" alone, so encode the token by hand.
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        parts.percentEncodedQuery = "access_token=" + (token.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")
        guard let url = parts.url else { throw URLError(.badURL) }
        return url
    }

    // token: a current access token, asked again on every attempt. Throw from it with `expired` returning true
    // to stop for good (the session is gone; the next start() tries again).
    func start(server: String, token: @escaping Token,
               expired: @escaping @Sendable (Error) -> Bool = { _ in false }) {
        stop()
        generation += 1
        let run = generation
        backoff.reset()
        connected = false
        status = .connecting
        runner = Task { [weak self] in
            while !Task.isCancelled {
                guard let delay = await self?.attempt(run, server: server, token: token, expired: expired) else { return }
                do { try await Task.sleep(nanoseconds: UInt64(delay * 1e9)) } catch { return }
            }
        }
    }

    func stop() {
        generation += 1
        runner?.cancel()
        runner = nil
        debouncer?.cancel()
        debouncer = nil
        socket?.close()
        socket = nil
        status = .stopped
    }

    // One connection from dial to drop. Returns how long to wait before the next one, or nil to give up.
    private func attempt(_ run: Int, server: String, token: Token,
                         expired: @Sendable (Error) -> Bool) async -> TimeInterval? {
        guard run == generation else { return nil }
        status = .connecting
        var live: (any LiveSocket)?
        var pinger: Task<Void, Never>?
        var deadline: Task<Void, Never>?
        defer {
            pinger?.cancel()
            deadline?.cancel()
            live?.close()
        }
        do {
            let access = try await token()
            guard run == generation else { return nil } // locked while the token was being fetched
            let ws = connect(try Self.hub(server: server, token: access))
            live = ws
            socket = ws
            // A server that never answers the handshake would otherwise hold the socket forever.
            let limit = timing.handshake
            deadline = Task {
                do { try await Task.sleep(nanoseconds: UInt64(limit * 1e9)) } catch { return }
                ws.close()
            }
            try await ws.send(text: SignalR.handshake)
            let first = try await ws.receive()
            deadline?.cancel()
            guard run == generation else { return nil }
            guard let answer = SignalR.handshakeAnswer(first), answer.accepted else { throw Refused() }
            backoff.reset()
            status = .connected
            // Changes made while the socket was down were never announced.
            if connected { changed(run) }
            connected = true
            if SignalR.hasInvocation(answer.rest) { changed(run) }
            let interval = timing.ping
            pinger = Task {
                while !Task.isCancelled {
                    do {
                        try await Task.sleep(nanoseconds: UInt64(interval * 1e9))
                        try await ws.send(data: SignalR.ping)
                    } catch {
                        ws.close()
                        return
                    }
                }
            }
            while run == generation {
                let data = try await ws.receive()
                if run == generation && SignalR.hasInvocation(data) { changed(run) }
            }
            return nil
        } catch {
            guard run == generation else { return nil }
            if expired(error) {
                status = .expired
                return nil
            }
            status = .waiting
            return backoff.next()
        }
    }

    private func changed(_ run: Int) {
        debouncer?.cancel()
        let wait = timing.debounce
        debouncer = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: UInt64(wait * 1e9)) } catch { return }
            await self?.fire(run)
        }
    }

    private func fire(_ run: Int) async {
        guard run == generation else { return }
        // Its own task: a later frame cancels the debounce wait, never a sync already under way.
        let onChange = onChange
        Task { await onChange() }
    }
}
