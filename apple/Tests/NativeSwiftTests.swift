// Tests for the native engines and view model: LiveSync, the generator, VaultModel. Its own program, apart from
// Flow.swift. From apple/, after ./argon.sh and the argon objects test.sh builds:
//
//   xcrun swiftc -swift-version 5 -parse-as-library -import-objc-header .build/argon/include/argon2.h \
//     Core/*.swift App/Views/*.swift Tests/NativeSwiftTests.swift .build/argon/*.o -o .build/native && .build/native
//
// LIVE_HUB=ws://127.0.0.1:PORT/notifications/hub LIVE_TOKEN=… runs the live check against a real server instead.
import Foundation
import Network

private var checks = 0
private func expect(_ condition: @autoclosure () throws -> Bool, _ what: String = "", line: Int = #line) {
    checks += 1
    if (try? condition()) != true {
        print("FAILED at line \(line) \(what)")
        exit(1)
    }
}

// Waits for something another task does, without guessing how long it takes.
private func eventually(_ what: String = "", line: Int = #line, _ test: @escaping () async -> Bool) async {
    for _ in 0..<400 {
        if await test() {
            checks += 1
            return
        }
        try? await Task.sleep(for: .milliseconds(10))
    }
    print("TIMED OUT at line \(line) \(what)")
    exit(1)
}

// MARK: - SignalR frames

private func msgpack(_ value: Any?) -> [UInt8] {
    switch value {
    case nil: return [0xc0]
    case let n as Int: return n < 128 ? [UInt8(n)] : [0xcd, UInt8(n >> 8), UInt8(n & 255)]
    case let s as String:
        let bytes = Array(s.utf8)
        return (bytes.count < 32 ? [0xa0 | UInt8(bytes.count)] : [0xd9, UInt8(bytes.count)]) + bytes
    case let a as [Any?]: return [0x90 | UInt8(a.count)] + a.flatMap { msgpack($0) }
    case let m as [String: Any?]:
        return [0x80 | UInt8(m.count)] + m.sorted { $0.key < $1.key }.flatMap { msgpack($0.key) + msgpack($0.value) }
    default: fatalError("unsupported")
    }
}
private func frame(_ body: [UInt8]) -> [UInt8] {
    var length = body.count, prefix: [UInt8] = []
    repeat {
        prefix.append(UInt8(length & 0x7f) | (length > 0x7f ? 0x80 : 0))
        length >>= 7
    } while length > 0
    return prefix + body
}
private func update(type: Int, target: String = "ReceiveMessage", padding: Int = 0) -> Data {
    let args: [Any?] = [["ContextId": "c", "Type": type, "Payload": String(repeating: "x", count: padding)] as [String: Any?]]
    return Data(frame(msgpack([1, [:] as [String: Any?], nil, target, args] as [Any?])))
}

private func frames() {
    expect(SignalR.ping == Data([2, 0x91, 6]))
    expect(SignalR.handshake == "{\"protocol\":\"messagepack\",\"version\":1}\u{1e}")
    expect(!SignalR.hasInvocation(SignalR.ping), "ping")
    expect(SignalR.hasInvocation(update(type: 1)), "cipher create")
    expect(SignalR.hasInvocation(update(type: 5)), "vault")
    for type in 12...14 { expect(!SignalR.hasInvocation(update(type: type)), "send only") }
    expect(SignalR.hasInvocation(update(type: 12, target: "Other")), "ambiguous counts")
    expect(SignalR.hasInvocation(update(type: 1, padding: 200)), "two-byte length")
    expect(SignalR.hasInvocation(SignalR.ping + update(type: 13) + update(type: 0)), "later frame")
    expect(!SignalR.hasInvocation(update(type: 1).dropLast()), "truncated")
    expect(!SignalR.hasInvocation(Data([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1])), "over-long length")
    expect(!SignalR.hasInvocation(Data()), "empty")
    var noise = SystemRandomNumberGenerator()
    for _ in 0..<5_000 { // hostile bytes never trap
        _ = SignalR.hasInvocation(Data((0..<Int.random(in: 0...40)).map { _ in UInt8.random(in: .min ... .max, using: &noise) }))
    }
    expect(SignalR.handshakeAnswer(Data("{}\u{1e}".utf8))?.accepted == true)
    expect(SignalR.handshakeAnswer(Data("{\"error\":\"no\"}\u{1e}".utf8))?.accepted == false)
    expect(SignalR.handshakeAnswer(Data("{}\u{1e}".utf8) + SignalR.ping)?.rest == SignalR.ping)
    expect(SignalR.handshakeAnswer(Data("{}".utf8)) == nil)
    expect(SignalR.handshakeAnswer(SignalR.ping) == nil)

    var backoff = Backoff()
    expect((0..<8).map { _ in backoff.next() } == [1, 2, 4, 8, 16, 32, 60, 60])
    backoff.reset()
    expect(backoff.next() == 1)
    for _ in 0..<200 { expect(backoff.next() <= 60) }

    let hub = try? LiveSync.hub(server: "https://vault.example.com/", token: "a+b/c=&d")
    expect(hub?.absoluteString == "wss://vault.example.com/notifications/hub?access_token=a%2Bb%2Fc%3D%26d")
    expect((try? LiveSync.hub(server: "https://example.com:8443/vw", token: "t"))?.absoluteString
           == "wss://example.com:8443/vw/notifications/hub?access_token=t")
    expect((try? LiveSync.hub(server: "https://vault.bitwarden.eu", token: "t"))?.host == "notifications.bitwarden.eu")
    for bad in ["http://vault.example.com", "https://user@vault.example.com", "vault.example.com", ""] {
        expect((try? LiveSync.hub(server: bad, token: "t")) == nil, bad)
    }
}

// MARK: - LiveSync over a fake socket

private actor Count {
    private(set) var value = 0
    func add() { value += 1 }
}

private final class FakeSocket: LiveSocket, @unchecked Sendable {
    private let lock = NSLock()
    private var texts: [String] = [], datas: [Data] = []
    private var closedFlag = false
    private let stream: AsyncThrowingStream<Data, Error>
    private let continuation: AsyncThrowingStream<Data, Error>.Continuation
    private var iterator: AsyncThrowingStream<Data, Error>.Iterator

    init() {
        (stream, continuation) = AsyncThrowingStream<Data, Error>.makeStream()
        iterator = stream.makeAsyncIterator()
    }
    var sentText: [String] { lock.withLock { texts } }
    var sentData: [Data] { lock.withLock { datas } }
    var closed: Bool { lock.withLock { closedFlag } }
    func deliver(_ data: Data) { continuation.yield(data) }
    func drop() { continuation.finish(throwing: URLError(.networkConnectionLost)) }
    func send(text: String) async throws { lock.withLock { texts.append(text) } }
    func send(data: Data) async throws { lock.withLock { datas.append(data) } }
    func receive() async throws -> Data {
        guard let data = try await iterator.next() else { throw URLError(.cancelled) }
        return data
    }
    func close() {
        lock.withLock { closedFlag = true }
        continuation.finish()
    }
}

private final class Sockets: @unchecked Sendable {
    private let lock = NSLock()
    private var list: [FakeSocket] = []
    var all: [FakeSocket] { lock.withLock { list } }
    func make() -> FakeSocket {
        let socket = FakeSocket()
        lock.withLock { list.append(socket) }
        return socket
    }
}

private func liveSync() async {
    var timing = LiveSync.Timing()
    expect(timing.ping == 20 && timing.debounce == 1.5)
    timing.ping = 0.03
    timing.debounce = 0.15
    timing.handshake = 0.2
    timing.backoff = Backoff(base: 0.02, cap: 0.05)
    let sockets = Sockets(), changes = Count()
    let sync = LiveSync(timing: timing, connect: { _ in sockets.make() }, onChange: { await changes.add() })
    await sync.start(server: "https://vault.example.com", token: { "token" })
    await eventually("dialled") { sockets.all.count == 1 && sockets.all[0].sentText == [SignalR.handshake] }
    var socket = sockets.all[0]
    socket.deliver(Data("{}\u{1e}".utf8))
    await eventually("connected") { await sync.status == .connected }
    await eventually("pings") { socket.sentData.filter { $0 == SignalR.ping }.count >= 2 }
    for _ in 0..<5 { socket.deliver(update(type: 1)) }
    socket.deliver(SignalR.ping)
    await eventually("debounced") { await changes.value == 1 }
    try? await Task.sleep(for: .milliseconds(300))
    var seen = await changes.value
    expect(seen == 1, "one sync for a burst")

    // A drop reconnects, and syncs what may have been missed.
    socket.drop()
    await eventually("redialled") { sockets.all.count == 2 && !sockets.all[1].sentText.isEmpty }
    expect(socket.closed)
    socket = sockets.all[1]
    socket.deliver(Data("{}\u{1e}".utf8))
    await eventually("synced after reconnect") { await changes.value == 2 }

    // Stopping (lock, background) closes the socket and drops a pending sync.
    socket.deliver(update(type: 1))
    try? await Task.sleep(for: .milliseconds(30))
    await sync.stop()
    try? await Task.sleep(for: .milliseconds(400))
    seen = await changes.value
    expect(seen == 2, "nothing after stop")
    expect(socket.closed)
    var status = await sync.status
    expect(status == .stopped)
    expect(sockets.all.count == 2, "no reconnect after stop")

    // A silent server is given up on and retried.
    await sync.start(server: "https://vault.example.com", token: { "token" })
    await eventually("handshake timeout") { sockets.all.count >= 4 }
    expect(sockets.all[2].closed)
    await sync.stop()

    // An expired session stops for good.
    let before = sockets.all.count
    await sync.start(server: "https://vault.example.com", token: { throw Failure.authentication },
                     expired: { if case Failure.authentication = $0 { return true }; return false })
    await eventually("expired") { await sync.status == .expired }
    try? await Task.sleep(for: .milliseconds(100))
    status = await sync.status
    expect(status == .expired && sockets.all.count == before)

    // Locked while the token was being fetched: never dials.
    await sync.start(server: "https://vault.example.com", token: {
        try await Task.sleep(for: .milliseconds(80))
        return "late"
    })
    await sync.stop()
    try? await Task.sleep(for: .milliseconds(150))
    expect(sockets.all.count == before)
}

// The real URLSession socket against a WebSocket server in this process.
private final class Hub: @unchecked Sendable {
    let listener: NWListener
    private let lock = NSLock()
    private var connection: NWConnection?
    private var got: [Data] = []
    var received: [Data] { lock.withLock { got } }

    init() throws {
        let parameters = NWParameters.tcp
        parameters.defaultProtocolStack.applicationProtocols.insert(NWProtocolWebSocket.Options(), at: 0)
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return }
            self.lock.withLock { self.connection = connection }
            connection.start(queue: .global())
            self.read(connection)
        }
        listener.start(queue: .global())
    }
    private func read(_ connection: NWConnection) {
        connection.receiveMessage { [weak self] data, _, _, error in
            guard let self, let data, error == nil else { return }
            self.lock.withLock { self.got.append(data) }
            if data == Data(SignalR.handshake.utf8) { self.send(Data("{}\u{1e}".utf8), .binary) }
            self.read(connection)
        }
    }
    func send(_ data: Data, _ opcode: NWProtocolWebSocket.Opcode) {
        let context = NWConnection.ContentContext(identifier: "m", metadata: [NWProtocolWebSocket.Metadata(opcode: opcode)])
        lock.withLock { connection }?.send(content: data, contentContext: context, isComplete: true,
                                           completion: .contentProcessed { _ in })
    }
    func stop() {
        lock.withLock { connection }?.cancel()
        listener.cancel()
    }
}

private func realSocket() async throws {
    let hub = try Hub()
    await eventually("listening") { (hub.listener.port?.rawValue ?? 0) != 0 }
    let port = hub.listener.port!.rawValue
    var timing = LiveSync.Timing()
    timing.ping = 0.05
    timing.debounce = 0.05
    let changes = Count()
    let sync = LiveSync(timing: timing, connect: { url in
        var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        parts.scheme = "ws"
        parts.host = "127.0.0.1"
        parts.port = Int(port)
        return URLSessionLiveSocket(parts.url!)
    }, onChange: { await changes.add() })
    await sync.start(server: "https://vault.example.com", token: { "token" })
    await eventually("real handshake") { await sync.status == .connected }
    await eventually("real ping") { hub.received.contains(SignalR.ping) }
    hub.send(update(type: 0), .binary)
    await eventually("real change") { await changes.value == 1 }
    await sync.stop()
    hub.stop()
}

// Against a real Vaultwarden: the caller changes the vault once this prints "connected".
private func live(_ address: String, _ token: String) async {
    let changes = Count()
    let sync = LiveSync(connect: { _ in
        var parts = URLComponents(string: address)!
        parts.queryItems = [URLQueryItem(name: "access_token", value: token)]
        return URLSessionLiveSocket(parts.url!)
    }, onChange: { await changes.add() })
    await sync.start(server: "https://placeholder.example.com", token: { token })
    await eventually("live handshake") { await sync.status == .connected }
    print("connected")
    fflush(stdout)
    for _ in 0..<600 where await changes.value == 0 { try? await Task.sleep(for: .milliseconds(100)) }
    let seen = await changes.value
    expect(seen >= 1, "no change announced")
    print("changed")
    await sync.stop()
}

// MARK: - Generator

private struct Seeded: RandomNumberGenerator {
    var state: UInt64
    mutating func next() -> UInt64 {
        state &+= 0x9e3779b97f4a7c15
        var z = state
        z = (z ^ (z >> 30)) &* 0xbf58476d1ce4e5b9
        z = (z ^ (z >> 27)) &* 0x94d049bb133111eb
        return z ^ (z >> 31)
    }
}

private func generator() throws {
    var random = Seeded(state: 1)
    var options = GeneratorOptions()
    expect(options.length == 20 && options.words == 5 && options.separator == "-" && options.type == .password)
    for _ in 0..<500 {
        options.length = 8
        let p = WardGenerator.password(options, using: &random)
        expect(p.count == 8 && p.contains(where: \.isUppercase) && p.contains(where: \.isLowercase)
               && p.contains(where: \.isNumber) && p.contains { "!@#$%^&*-_".contains($0) }, p)
        expect(!p.contains { "IlO01o".contains($0) }, "look-alikes")
    }
    var only = GeneratorOptions()
    only.upper = false; only.lower = false; only.symbols = false; only.length = 1000
    let digits = WardGenerator.password(only, using: &random)
    expect(digits.count == 128 && digits.allSatisfy(\.isNumber))
    only.digits = false
    expect(only.normalized.lower, "at least one set")

    expect(WardGenerator.words.count == 7776 && Set(WardGenerator.words).count == 7776)
    if let source = try? String(contentsOfFile: "../vendor/eff_large_wordlist.js", encoding: .utf8) {
        let parts = source.split(separator: "`")
        expect(parts[parts.count - 2].split(separator: "\n") == WardGenerator.words, "same list as the extension")
    }
    var phrase = GeneratorOptions()
    phrase.type = .passphrase; phrase.words = 4; phrase.separator = " "; phrase.capitalize = true; phrase.number = true
    for _ in 0..<100 {
        let parts = WardGenerator.passphrase(phrase, using: &random).split(separator: " ")
        expect(parts.count == 4 && parts.allSatisfy { $0.first!.isUppercase })
        expect(parts.filter { $0.last!.isNumber }.count == 1)
    }
    var user = GeneratorOptions()
    user.type = .username
    let plain = try WardGenerator.username(user, using: &random)
    expect(WardGenerator.words.contains(Substring(plain)))
    user.userType = .plus; user.email = " sam+old@example.com "
    let plus = try WardGenerator.username(user, using: &random)
    expect(plus.range(of: "^sam\\+[a-z-]+[0-9]{4}@example\\.com$", options: .regularExpression) != nil, plus)
    user.userType = .catchall; user.domain = "@example.org"
    let caught = try WardGenerator.username(user, using: &random)
    expect(caught.range(of: "^[a-z-]+[0-9]{4}@example\\.org$", options: .regularExpression) != nil, caught)
    for (kind, email, domain, error) in [(GeneratorOptions.UserKind.plus, "@x.com", "", GeneratorError.email),
                                         (.plus, "", "", .email), (.catchall, "", "nodot", .domain)] {
        user.userType = kind; user.email = email; user.domain = domain
        do {
            _ = try WardGenerator.username(user, using: &random)
            expect(false, "should refuse")
        } catch let refused as GeneratorError { expect(refused == error) }
    }

    // The numbers gen.js bits() gives for the same options.
    var a = GeneratorOptions()
    expect(WardGenerator.bits(a) == 120)
    a.length = 8; a.upper = false; a.symbols = false; a.digits = false
    expect(WardGenerator.bits(a) == 36)
    var b = GeneratorOptions()
    b.length = 128; b.avoidAmbiguous = false
    expect(WardGenerator.bits(b) == 789)
    var c = GeneratorOptions()
    c.type = .passphrase
    expect(WardGenerator.bits(c) == 64)
    c.words = 3; c.number = true
    expect(WardGenerator.bits(c) == 43)
    expect(PasswordStrength(bits: 59) == .weak && PasswordStrength(bits: 60) == .fair && PasswordStrength(bits: 90) == .strong)
    expect(PasswordStrength.estimatedBits("") == 0 && PasswordStrength.estimatedBits("password") < 10)
    expect(PasswordStrength.estimatedBits("aaaaaaaaaaaaaaaa") < 20 && PasswordStrength.estimatedBits("abcdefgh") < 20)
    expect(PasswordStrength.estimatedBits("kQ7!mZ2#vR9@xL4$pT") >= 90)

    var first = Seeded(state: 7), second = Seeded(state: 7)
    expect(WardGenerator.password(GeneratorOptions(), using: &first) == WardGenerator.password(GeneratorOptions(), using: &second))
    expect(try WardGenerator.generate(GeneratorOptions()) != WardGenerator.generate(GeneratorOptions()))

    let stale = try JSONDecoder().decode(GeneratorOptions.self,
        from: Data(#"{"length":4,"words":"many","separator":"-----","type":"nonsense","capitalize":true}"#.utf8))
    expect(stale.length == 8 && stale.words == 5 && stale.separator == "---" && stale.type == .password && stale.capitalize)
    let suite = "ward.tests.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    expect(GeneratorOptions.load(from: defaults) == GeneratorOptions())
    phrase.save(to: defaults)
    expect(GeneratorOptions.load(from: defaults) == phrase)
}

// MARK: - Model

private actor Gatekeeper {
    private var waiting: [CheckedContinuation<Void, Never>] = []
    private var open = false
    var held: Int { waiting.count }
    func wait() async {
        if open { return }
        await withCheckedContinuation { waiting.append($0) }
    }
    func release() {
        open = true
        waiting.forEach { $0.resume() }
        waiting = []
    }
}

@MainActor private func model() async throws {
    let backend = SampleVaultBackend()
    let model = VaultModel(backend: backend)
    await model.load()
    expect(model.phase == .open && model.items.count == 8)
    expect(model.items.allSatisfy { $0.password.isEmpty && $0.totp.isEmpty && $0.notes.isEmpty }, "list holds no secrets")
    func names(_ filter: VaultFilter, _ search: String = "") -> [String] {
        model.filter = filter
        model.search = search
        return model.visible.map(\.name)
    }
    expect(names(.all) == ["Build server", "Everyday card", "GitHub", "Router", "Sam Example", "Wi-Fi"])
    expect(names(.type(.login)) == ["GitHub", "Router"])
    expect(names(.type(.sshKey)) == ["Build server"])
    expect(names(.favorites) == ["GitHub"])
    expect(names(.folder("f1")) == ["Router", "Wi-Fi"])
    expect(names(.folder(nil)) == ["Build server", "Everyday card", "Sam Example"])
    expect(names(.archived) == ["Old forum"])
    expect(names(.trash) == ["Closed account"])
    expect(names(.all, "  GITHUB.com ") == ["GitHub"])
    expect(names(.all, "sam@example.com") == ["GitHub", "Sam Example"])
    expect(names(.all, "1111") == ["Everyday card"])
    expect(names(.all, "zzz").isEmpty)
    expect(names(.trash, "closed") == ["Closed account"])
    _ = names(.all)
    expect(model.item("4")?.subtitle == "Visa · •••• 1111 · 03/29")
    expect(model.item("5")?.subtitle == "Sam Example · Austin")

    await model.open("1")
    expect(model.detail?.password == "correct-Horse7-battery-staple" && model.selection == "1")
    await model.setArchived("1", true)
    expect(model.selection == nil && model.detail == nil && !names(.all).contains("GitHub"))
    expect(names(.archived).contains("GitHub"))
    await model.setArchived("1", false)
    expect(names(.all).contains("GitHub"))
    await model.trash("1")
    expect(names(.trash).contains("GitHub") && !names(.favorites).contains("GitHub"))
    await model.restore("1")
    expect(names(.favorites) == ["GitHub"])
    await model.deletePermanently("1")
    expect(model.item("1") != nil && model.problem != nil, "only from the trash")
    model.problem = nil
    await model.trash("2")
    await model.deletePermanently("2")
    expect(model.item("2") == nil)

    _ = names(.all)
    await model.toggleFavorite("3")
    expect(model.item("3")?.favorite == true)
    await model.deletePasskey("1", credential: "k1")
    await model.open("1")
    expect(model.detail?.passkeys.isEmpty == true)

    // Clone: a new item without what belongs to the original.
    let original = model.detail!
    await model.clone("1")
    guard case .edit(var copy) = model.sheet else { return expect(false, "clone opens the editor") }
    expect(copy.isNew && copy.name == "GitHub - Clone" && copy.password == original.password && copy.fields == original.fields)
    expect(copy.history.isEmpty && copy.passkeys.isEmpty && copy.attachments.isEmpty)
    let count = model.items.count
    let cloned = await model.save(copy)
    expect(cloned && model.sheet == nil && model.items.count == count + 1 && model.detail?.name == "GitHub - Clone")

    // A changed password lands in the history; a stale revision is refused.
    copy = model.detail!
    var stale = copy
    copy.password = "another-one"
    let changed = await model.save(copy)
    expect(changed && model.detail?.history.first?.password == original.password)
    stale.name = "Stale"
    let refused = await model.save(stale)
    expect(!refused && model.problem?.contains("changed") == true)
    model.problem = nil

    var invalid = VaultItem()
    expect(invalid.problem != nil)
    invalid.name = "x"
    invalid.uris = [ItemURI(uri: "(", match: .regex)]
    expect(invalid.problem?.contains("regular expression") == true)
    model.newItem(.card)
    guard case .edit(let fresh) = model.sheet else { return expect(false, "new item") }
    expect(fresh.type == .card && fresh.isNew)

    // Custom fields.
    var item = VaultItem(type: .login)
    item.addField(.text)
    item.addField(.boolean)
    item.addField(.linked)
    expect(item.fields.map(\.value) == ["", "false", ""] && item.fields[2].linkedId == 100)
    let first = item.fields[0].id
    item.fields[0].value = "keep"
    item.setFieldKind(first, .hidden)
    expect(item.fields[0].value == "keep" && item.fields[0].kind == .hidden)
    item.setFieldKind(first, .boolean)
    expect(item.fields[0].value == "false")
    item.setFieldKind(first, .text)
    expect(item.fields[0].value == "")
    item.fields[0].value = "secret"
    item.setFieldKind(first, .linked)
    expect(item.fields[0].value == "" && item.fields[0].linkedId == 100)
    item.setFieldKind(first, .text)
    expect(item.fields[0].linkedId == nil)
    item.removeField(first)
    expect(item.fields.count == 2)
    var note = VaultItem(type: .note)
    note.addField(.linked)
    expect(note.fields.isEmpty, "notes have nothing to link to")

    // Copy, TOTP and health.
    backend.copied = []
    let copiedPassword = await model.copy(.password, of: "1")
    let copiedCode = await model.copy(.totp, of: "1")
    let nothing = await model.copy(.username, of: "3")
    expect(copiedPassword && copiedCode && !nothing && backend.copied.count == 2)
    expect(backend.copied[0] == original.password && backend.copied[1].count == 6)
    expect(OneTimeCode(secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", at: Date(timeIntervalSince1970: 59))?.spaced == "287 082")
    let health = await model.health()
    expect(health != nil)
    let report = VaultHealth.check(SampleVaultBackend.sampleItems + [{ () -> VaultItem in
        var twin = VaultItem()
        twin.id = "twin"
        twin.password = "admin"
        return twin
    }()])
    expect(report.reused == ["2", "twin"] && report.weak == ["2", "twin"] && report.insecure == ["2"])
    expect(report.withoutCode == ["2", "twin"], "a login with a code or passkey is covered")

    // Settings.
    await model.update { $0.defaultMatch = .host; $0.lockTimeout = .fiveMinutes }
    expect(backend.stored.defaultMatch == .host && backend.stored.lockTimeout == .fiveMinutes)
    expect(VaultSettings.blockedHost(" https://Example.com/login ") == "example.com")
    expect(VaultSettings.blockedHost("two words") == nil && VaultSettings.blockedHost("") == nil)
    await model.setPIN("1")
    expect(model.settings.pinEnabled)
    await model.switchAccount("a2")
    expect(model.activeAccount == "a2" && model.phase == .open && model.selection == nil)

    // Locking clears at once, before the backend hears of it.
    await model.open("1")
    model.search = "git"
    model.sheet = .settings
    model.lock()
    expect(model.phase == .locked && model.items.isEmpty && model.detail == nil && model.selection == nil
           && model.sheet == nil && model.search.isEmpty && model.folders.isEmpty)
    await eventually("backend locked") { await MainActor.run { backend.locked } }
    backend.copied = []
    model.copy("x")
    expect(backend.copied.isEmpty, "nothing copied while locked")
    await model.load()
    expect(model.phase == .locked && model.items.isEmpty)

    // An answer that arrives after a lock never puts the vault back.
    let gate = Gatekeeper()
    let slow = SampleVaultBackend()
    let second = VaultModel(backend: slow)
    await second.load()
    slow.beforeAnswer = { await gate.wait() }
    let opening = Task { await second.open("1") }
    let reloading = Task { await second.refresh() }
    await eventually("both held") { await gate.held == 2 }
    second.didLock()
    await gate.release()
    await opening.value
    await reloading.value
    expect(second.phase == .locked && second.items.isEmpty && second.detail == nil && second.problem == nil)
}

// What the views hand back must be what Vault can write, and what Vault reads must survive the trip.
private func wiring() throws {
    let key = try VaultKey(Data((0..<64).map { UInt8($0) }))
    let profile = UUID().uuidString
    let state = Snapshot(account: UUID(), server: "https://vault.example.com", email: "sam@example.com", device: "d",
                         protectedKey: "", kdf: KDF(kdf: 0, kdfIterations: 600_000, kdfMemory: nil, kdfParallelism: nil),
                         passwordAt: Date(), tokens: "", sync: try (["profile": ["id": profile], "ciphers": []] as Object).json())
    let vault = try Vault(state, key)
    var login = VaultItem()
    login.name = "Example"
    login.username = "sam"
    login.password = "p"
    login.uris = [ItemURI(uri: "https://example.com"), ItemURI(uri: "  ")]
    var raw = try vault.encode(login.payload)
    raw["id"] = UUID().uuidString
    raw["revisionDate"] = "2026-12-30T00:00:00Z"
    var read = VaultItem(object: try Item(raw, user: key, orgs: [:]).detail())
    expect(read?.name == "Example" && read?.username == "sam" && read?.password == "p")
    expect(read?.uris == [ItemURI(uri: "https://example.com")] && read?.revision == "2026-12-30T00:00:00Z")
    var card = VaultItem(type: .card)
    card.name = "Card"
    card.card = ["number": "4111111111111111", "brand": "Visa"]
    var rawCard = try vault.encode(card.payload)
    rawCard["id"] = UUID().uuidString
    read = VaultItem(object: try Item(rawCard, user: key, orgs: [:]).detail())
    expect(read?.type == .card && read?.card == card.card)
    expect(VaultItem(object: ["id": "x", "type": 9]) == nil && VaultItem(object: [:]) == nil)
}

private func rest() {
    // The colours popup.js hue() picks for the same names.
    for (name, color) in [("GitHub", UInt32(0x9333ea)), ("Router", 0xe2553f), ("Zoë", 0xea8a0c), ("🔐 Bank", 0xe2553f), ("", 0x4b5563)] {
        expect(AvatarPalette.color(for: name) == color, name)
    }
    if let popup = try? String(contentsOfFile: "../popup.js", encoding: .utf8),
       let line = popup.split(separator: "\n").first(where: { $0.hasPrefix("const PALETTE = [") }) {
        let listed = line.split(separator: "'").filter { $0.hasPrefix("#") }.compactMap { UInt32($0.dropFirst(), radix: 16) }
        expect(listed == AvatarPalette.colors, "palette in step with popup.js")
    }
    let link = "otpauth://totp/Example:sam?secret=JBSWY3DPEHPK3PXP&issuer=Example"
    expect(OTPSetup.accept(" \(link)\n") == link && OTPSetup.accept("JBSW Y3DP EHPK 3PXP") != nil)
    for bad in ["otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP", "https://example.com", "hello world!", "",
                "otpauth://totp/x", "otpauth://totp/x?secret=1!"] {
        expect(OTPSetup.accept(bad) == nil, bad)
    }
    func layout(_ w: Double, _ h: Double, top: Double = 59, right: Double = 0) -> DuoLayout {
        DuoLayout(width: w, height: h, top: top, right: right, bottom: 34, left: 0)
    }
    expect(!layout(402, 874).usesSplit && !layout(402, 874).usesRail && !layout(402, 874).usesBand)
    expect(layout(951, 669, top: 0, right: 84).usesSplit && layout(951, 669, top: 0, right: 84).usesRail)
    expect(layout(669, 951, top: 82).usesSplit && layout(669, 951, top: 82).usesBand)
    expect(!layout(678, 466, top: 0, right: 84).usesSplit && layout(678, 466, top: 0, right: 84).usesRail)
}

@main struct NativeSwiftTests {
    static func main() async throws {
        let environment = ProcessInfo.processInfo.environment
        if let address = environment["LIVE_HUB"], let token = environment["LIVE_TOKEN"] {
            await live(address, token)
            return
        }
        frames()
        await liveSync()
        try await realSocket()
        try generator()
        try await model()
        try wiring()
        rest()
        print("Native tests passed: \(checks) checks")
    }
}
