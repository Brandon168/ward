import CryptoKit
import Foundation

// The shared page can be newer than the app that carries it. A bundle is a
// signed manifest (version, host version, a hash per file) and those files.
// Nothing is used before the signature and every hash check out, both when it
// is downloaded and each time it is loaded. The built-in copy is always there.
struct Page: Equatable {
    let version: Int
    let index: URL
    let downloaded: Bool
}

struct Manifest: Decodable {
    struct File: Decodable { let sha256: String; let size: Int }
    let version: Int
    let host: Int
    let files: [String:File]
}

final class Updates: @unchecked Sendable {
    typealias Fetch = @Sendable (URL) async throws -> Data
    enum Refusal: String, Error { case signature, host, files, content }
    private struct Envelope: Decodable { let manifest: Data; let signature: Data }

    private let builtIn: Page
    private let host: Int
    private let key: Curve25519.Signing.PublicKey
    private let source: URL
    private let root: URL
    private let defaults: UserDefaults
    private let fetch: Fetch
    private let lock = NSLock()
    private var checking = false

    // Without a source and key (a plain checkout build) there are no updates.
    init?(builtIn: Page, host: Int, key: String, source: String, root: URL, defaults: UserDefaults, fetch: @escaping Fetch = Updates.download) {
        guard host > 0, let data = Data(base64Encoded:key), let key = try? Curve25519.Signing.PublicKey(rawRepresentation:data),
              let source = URL(string:source), source.scheme == "https", source.host != nil else { return nil }
        self.builtIn = builtIn
        self.host = host
        self.key = key
        self.source = source
        self.root = root
        self.defaults = defaults
        self.fetch = fetch
    }

    // MARK: Checks

    private func open(_ data: Data) throws -> Manifest {
        guard let envelope = try? JSONDecoder().decode(Envelope.self,from:data),
              key.isValidSignature(envelope.signature,for:Data("Ward UI v1\n".utf8)+envelope.manifest),
              let manifest = try? JSONDecoder().decode(Manifest.self,from:envelope.manifest) else { throw Refusal.signature }
        guard manifest.host == host else { throw Refusal.host }
        // Flat names only, so no entry can leave its folder.
        guard manifest.files["index.html"] != nil, manifest.files.count <= 32, manifest.version > 0,
              manifest.files.allSatisfy({ name, file in
                  name.range(of:"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",options:.regularExpression) != nil &&
                  file.sha256.range(of:"^[0-9a-f]{64}$",options:.regularExpression) != nil && (1...4<<20).contains(file.size)
              }) else { throw Refusal.files }
        return manifest
    }
    private static func check(_ data: Data, _ file: Manifest.File) throws {
        guard data.count == file.size,
              SHA256.hash(data:data).map({ String(format:"%02x",$0) }).joined() == file.sha256 else { throw Refusal.content }
    }
    private func folder(_ version: Int) -> URL { root.appendingPathComponent(String(version),isDirectory:true) }
    // The stored files must be exactly the signed ones: none changed, missing, added or linked.
    private func stored(_ version: Int) throws -> Page {
        let folder = folder(version), files = folder.appendingPathComponent("files",isDirectory:true)
        let manifest = try open(Data(contentsOf:folder.appendingPathComponent("signed.json")))
        guard manifest.version == version,
              Set(try FileManager.default.contentsOfDirectory(atPath:files.path)) == Set(manifest.files.keys) else { throw Refusal.files }
        for (name,file) in manifest.files {
            let url = files.appendingPathComponent(name)
            guard try url.resourceValues(forKeys:[.isRegularFileKey]).isRegularFile == true else { throw Refusal.files }
            try Self.check(Data(contentsOf:url),file)
        }
        return Page(version:version,index:files.appendingPathComponent("index.html"),downloaded:true)
    }
    private var versions: [Int] {
        ((try? FileManager.default.contentsOfDirectory(atPath:root.path)) ?? []).compactMap(Int.init).sorted(by:>)
    }
    // The newest version ever stored, so an older signed bundle can't come back.
    private var floor: Int { max(defaults.integer(forKey:"uiFloor"),versions.first ?? 0) }
    private func wanted(_ version: Int) -> Bool {
        version > builtIn.version && version >= floor && version != defaults.integer(forKey:"uiBroken") && !versions.contains(version)
    }

    // MARK: Use

    // The page to load now. A newer built-in copy beats an older download.
    func page() -> Page {
        for version in versions {
            if version > builtIn.version {
                do {
                    let page = try stored(version)
                    for old in versions where old < version { try? FileManager.default.removeItem(at:folder(old)) }
                    return page
                } catch { wardAuth.error("ui \(version, privacy: .public) unusable: \(String(describing:error), privacy: .public)") }
            }
            try? FileManager.default.removeItem(at:folder(version))
        }
        return builtIn
    }
    func hasNewer(than page: Page) -> Bool { (versions.first ?? 0) > page.version }
    // Its page didn't work. Never load or download this version again.
    func reject(_ page: Page) {
        guard page.downloaded else { return }
        wardAuth.error("ui \(page.version, privacy: .public) didn't work, using the built-in copy")
        defaults.set(max(floor,page.version),forKey:"uiFloor")
        defaults.set(page.version,forKey:"uiBroken")
        try? FileManager.default.removeItem(at:folder(page.version))
    }

    // MARK: Download

    // Silent by design: away from home there is simply no newer page.
    func check() async {
        guard begin() else { return }
        defer { end() }
        do {
            if let version = try await stage() { wardAuth.info("ui \(version, privacy: .public) ready for the next start") }
        } catch let error as Refusal {
            wardAuth.error("ui update refused: \(error.rawValue, privacy: .public)")
        } catch { wardAuth.info("ui update not reachable") }
    }
    private func begin() -> Bool { lock.withLock { if checking { return false }; checking = true; return true } }
    private func end() { lock.withLock { checking = false } }
    func stage() async throws -> Int? {
        let signed = try await fetch(source.appendingPathComponent("host-\(host).json"))
        let manifest = try open(signed)
        guard wanted(manifest.version) else { return nil }
        let manager = FileManager.default
        try manager.createDirectory(at:root,withIntermediateDirectories:true)
        for name in try manager.contentsOfDirectory(atPath:root.path) where name.hasPrefix("stage-") {
            try? manager.removeItem(at:root.appendingPathComponent(name))
        }
        let stage = root.appendingPathComponent("stage-"+UUID().uuidString,isDirectory:true)
        defer { try? manager.removeItem(at:stage) }
        let files = stage.appendingPathComponent("files",isDirectory:true)
        try manager.createDirectory(at:files,withIntermediateDirectories:true)
        for (name,file) in manifest.files {
            let data = try await fetch(source.appendingPathComponent("files").appendingPathComponent(file.sha256))
            try Self.check(data,file)
            try data.write(to:files.appendingPathComponent(name))
        }
        try signed.write(to:stage.appendingPathComponent("signed.json"))
        // One rename, so a version is there completely or not at all.
        try manager.moveItem(at:stage,to:folder(manifest.version))
        defaults.set(manifest.version,forKey:"uiFloor")
        return manifest.version
    }

    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    }
    static let download: Fetch = { url in
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 30
        config.allowsCellularAccess = false
        config.httpCookieStorage = nil
        config.urlCache = nil
        let session = URLSession(configuration:config,delegate:NoRedirect(),delegateQueue:nil)
        defer { session.finishTasksAndInvalidate() }
        let (data,response) = try await session.data(from:url)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return data
    }
}
