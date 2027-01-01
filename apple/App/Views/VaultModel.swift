import Foundation
import Observation
#if canImport(UIKit)
import UIKit
#endif

// The native screens' view of a vault. The views talk to VaultModel; VaultModel talks to a WardVaultBackend,
// which Session will implement. Nothing here needs UIKit to compile, so it runs in macOS tests and previews.

// MARK: - Items

enum ItemType: Int, CaseIterable, Sendable {
    case login = 1, note = 2, card = 3, identity = 4, sshKey = 5

    var title: String {
        switch self {
        case .login: return "Login"
        case .note: return "Secure note"
        case .card: return "Card"
        case .identity: return "Identity"
        case .sshKey: return "SSH key"
        }
    }
    var plural: String {
        switch self {
        case .login: return "Logins"
        case .note: return "Notes"
        case .card: return "Cards"
        case .identity: return "IDs"
        case .sshKey: return "SSH Keys"
        }
    }
    var symbol: String {
        switch self {
        case .login: return "key"
        case .note: return "note.text"
        case .card: return "creditcard"
        case .identity: return "person"
        case .sshKey: return "terminal"
        }
    }
    // The linked-field targets this type has (Bitwarden's LinkedIdType), as popup.js names them.
    var linkTargets: [(id: Int, name: String)] {
        switch self {
        case .login: return [(100, "Username"), (101, "Password")]
        case .card: return [(300, "Cardholder name"), (301, "Expiry month"), (302, "Expiry year"), (303, "Security code"),
                            (304, "Brand"), (305, "Number")]
        case .identity: return [(400, "Title"), (401, "Middle name"), (402, "Address"), (403, "Address line 2"),
                                (404, "Address line 3"), (405, "City"), (406, "State / province"), (407, "Postal code"),
                                (408, "Country"), (409, "Company"), (410, "Email"), (411, "Phone"),
                                (412, "Social security number"), (413, "Username"), (414, "Passport number"),
                                (415, "Licence number"), (416, "First name"), (417, "Last name"), (418, "Full name")]
        case .note, .sshKey: return []
        }
    }
}

// One labelled value of a card, identity or SSH key. `key` is the cipher's own field name.
struct SectionField: Identifiable, Sendable {
    let key, label: String
    var secret = false
    var id: String { key }

    static let card: [SectionField] = [
        .init(key: "cardholderName", label: "Cardholder name"), .init(key: "brand", label: "Brand"),
        .init(key: "number", label: "Number", secret: true), .init(key: "expMonth", label: "Expiry month"),
        .init(key: "expYear", label: "Expiry year"), .init(key: "code", label: "Security code", secret: true)]
    static let identity: [SectionField] = [
        .init(key: "title", label: "Title"), .init(key: "firstName", label: "First name"),
        .init(key: "middleName", label: "Middle name"), .init(key: "lastName", label: "Last name"),
        .init(key: "username", label: "Username"), .init(key: "company", label: "Company"),
        .init(key: "email", label: "Email"), .init(key: "phone", label: "Phone"),
        .init(key: "address1", label: "Address"), .init(key: "address2", label: "Address line 2"),
        .init(key: "address3", label: "Address line 3"), .init(key: "city", label: "City"),
        .init(key: "state", label: "State / province"), .init(key: "postalCode", label: "Postal code"),
        .init(key: "country", label: "Country"), .init(key: "ssn", label: "Social security number", secret: true),
        .init(key: "passportNumber", label: "Passport number", secret: true),
        .init(key: "licenseNumber", label: "Licence number", secret: true)]
    static let sshKey: [SectionField] = [
        .init(key: "publicKey", label: "Public key"), .init(key: "privateKey", label: "Private key", secret: true),
        .init(key: "keyFingerprint", label: "Fingerprint")]
}

struct ItemURI: Identifiable, Equatable, Sendable {
    var id = UUID()
    var uri = ""
    var match: URIMatch? // nil: the default from Settings

    static func == (a: ItemURI, b: ItemURI) -> Bool { a.uri == b.uri && a.match == b.match }

    // What the globe button opens: http(s) only, scheme optional.
    var url: URL? {
        let full = uri.contains("://") ? uri : "https://" + uri
        guard let url = URL(string: full), ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
              url.host?.isEmpty == false else { return nil }
        return url
    }
}

struct CustomField: Identifiable, Equatable, Sendable {
    enum Kind: Int, CaseIterable, Sendable {
        case text = 0, hidden = 1, boolean = 2, linked = 3
        var title: String {
            switch self {
            case .text: return "Text"
            case .hidden: return "Hidden"
            case .boolean: return "Checkbox"
            case .linked: return "Linked"
            }
        }
    }
    var id = UUID()
    var kind = Kind.text
    var name = ""
    var value = ""
    var linkedId: Int?

    var isOn: Bool {
        get { value == "true" }
        set { value = newValue ? "true" : "false" }
    }
    static func == (a: CustomField, b: CustomField) -> Bool {
        a.kind == b.kind && a.name == b.name && a.value == b.value && a.linkedId == b.linkedId
    }
}

struct PasswordHistoryEntry: Equatable, Sendable {
    var password: String
    var date: String?
}

struct PasskeyInfo: Identifiable, Equatable, Sendable {
    var id: String // credential id
    var rpId, userName: String
    var created: String?
}

struct VaultItem: Identifiable, Equatable, Sendable {
    var id = ""
    var type = ItemType.login
    var name = ""
    var username = ""
    var password = ""
    var totp = ""
    var notes = ""
    var uris: [ItemURI] = []
    var fields: [CustomField] = []
    var history: [PasswordHistoryEntry] = []
    var passkeys: [PasskeyInfo] = []
    var attachments: [AttachmentInfo] = []
    var card: [String: String] = [:]
    var identity: [String: String] = [:]
    var sshKey: [String: String] = [:]
    var favorite = false
    var reprompt = false
    var viewPassword = true
    var edit = true
    var folderId: String?
    var organizationId: String?
    var collectionIds: [String] = []
    var revision = ""
    var archivedDate: String?
    var deletedDate: String?
    var hasTotp = false

    var isNew: Bool { id.isEmpty }
    var isArchived: Bool { archivedDate != nil && deletedDate == nil }
    var isTrashed: Bool { deletedDate != nil }

    // The list's second line, as the extension shows it.
    var subtitle: String {
        switch type {
        case .login: return username.isEmpty ? (uris.first?.url?.host ?? "") : username
        case .note: return "Secure note"
        case .card:
            let digits = (card["number"] ?? "").filter(\.isNumber)
            let tail = digits.isEmpty ? "" : "•••• " + digits.suffix(4)
            let expiry = [card["expMonth"] ?? "", String((card["expYear"] ?? "").suffix(2))].filter { !$0.isEmpty }.joined(separator: "/")
            return [card["brand"] ?? "", tail, expiry].filter { !$0.isEmpty }.joined(separator: " · ")
        case .identity:
            let who = [identity["firstName"], identity["lastName"]].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " ")
            return [who, identity["city"] ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
        case .sshKey: return sshKey["keyFingerprint"] ?? ""
        }
    }

    // popup.js searches name, username, addresses and a few card and identity fields as one lowercase string.
    var searchText: String {
        var parts = [name, username]
        parts += uris.map(\.uri)
        parts += [card["brand"], card["cardholderName"], card["number"].map { String($0.suffix(4)) }].compactMap { $0 }
        parts += ["firstName", "lastName", "email", "city", "company"].compactMap { identity[$0] }
        return parts.filter { !$0.isEmpty }.joined(separator: " ").lowercased()
    }

    // MARK: Custom fields

    mutating func addField(_ kind: CustomField.Kind) {
        var field = CustomField(kind: kind)
        if kind == .boolean { field.value = "false" }
        if kind == .linked {
            guard let target = type.linkTargets.first else { return }
            field.linkedId = target.id
        }
        fields.append(field)
    }
    mutating func removeField(_ id: UUID) { fields.removeAll { $0.id == id } }
    // Changing the kind keeps what still makes sense and drops the rest.
    mutating func setFieldKind(_ id: UUID, _ kind: CustomField.Kind) {
        guard let i = fields.firstIndex(where: { $0.id == id }), fields[i].kind != kind else { return }
        if kind == .linked && type.linkTargets.isEmpty { return }
        let old = fields[i].kind
        fields[i].kind = kind
        fields[i].linkedId = kind == .linked ? type.linkTargets.first?.id : nil
        if kind == .linked || old == .linked { fields[i].value = "" }
        if kind == .boolean { fields[i].value = fields[i].value == "true" ? "true" : "false" }
        else if old == .boolean { fields[i].value = "" }
    }

    // A new, unsaved copy. Passkeys, attachments and history belong to the original and stay with it.
    func cloned() -> VaultItem {
        var copy = self
        copy.id = ""
        copy.revision = ""
        copy.name = name + " - Clone"
        copy.passkeys = []
        copy.attachments = []
        copy.history = []
        copy.archivedDate = nil
        copy.deletedDate = nil
        copy.edit = true
        return copy
    }

    // Why this draft can't be saved yet, or nil.
    var problem: String? {
        if name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "Enter a name." }
        if type == .login {
            for entry in uris where entry.match == .regex {
                if (try? NSRegularExpression(pattern: entry.uri)) == nil { return "Not a valid regular expression: \(entry.uri)" }
            }
        }
        if fields.contains(where: { $0.kind == .linked && $0.linkedId == nil }) { return "Choose what each linked field points to." }
        return nil
    }

    // MARK: Session's dictionaries

    init(type: ItemType = .login) { self.type = type }

    // Reads Session's list summary and detail shapes; keys it doesn't send yet keep their defaults.
    init?(object o: Object) {
        guard let id = o["id"] as? String, !id.isEmpty, let kind = (o["type"] as? Int).flatMap(ItemType.init) else { return nil }
        self.id = id
        type = kind
        name = o.str("name")
        username = o.str("username")
        password = o.str("password")
        totp = o.str("totp")
        notes = o.str("notes")
        hasTotp = o["hasTotp"] as? Bool ?? !totp.isEmpty
        let modes = o["m"] as? [Any] ?? o["match"] as? [Any] ?? []
        uris = (o["uris"] as? [String] ?? []).enumerated().map { i, uri in
            ItemURI(uri: uri, match: i < modes.count ? (modes[i] as? Int).flatMap(URIMatch.init) : nil)
        }
        fields = o.rows("fields").map {
            CustomField(kind: ($0["type"] as? Int).flatMap(CustomField.Kind.init) ?? .text,
                        name: $0.str("name"), value: $0.str("value"), linkedId: $0["linkedId"] as? Int)
        }
        history = o.rows("history").map { PasswordHistoryEntry(password: $0.str("password"), date: $0["at"] as? String) }
        passkeys = o.rows("passkeys").map {
            PasskeyInfo(id: $0.str("credentialId"), rpId: $0.str("rpId"), userName: $0.str("userName"),
                        created: $0["creationDate"] as? String)
        }
        attachments = o.rows("attachments").map {
            AttachmentInfo(id: $0.str("id"), fileName: $0.str("fileName"), sizeName: $0.str("sizeName"), size: 0)
        }
        card = o["card"] as? [String: String] ?? [:]
        identity = o["identity"] as? [String: String] ?? [:]
        sshKey = o["sshKey"] as? [String: String] ?? [:]
        favorite = o["favorite"] as? Bool ?? false
        reprompt = o["reprompt"] as? Int == 1
        viewPassword = o["viewPassword"] as? Bool ?? true
        edit = o["edit"] as? Bool ?? true
        folderId = o["folderId"] as? String
        organizationId = o["organizationId"] as? String
        collectionIds = o["collectionIds"] as? [String] ?? []
        revision = o.str("revision")
        archivedDate = o["archivedDate"] as? String
        deletedDate = o["deletedDate"] as? String
    }

    // The dictionary Vault.encode reads, plus the keys it has to learn (match, fields, folderId, favorite,
    // reprompt, sshKey).
    var payload: Object {
        var o: Object = ["id": id, "revision": revision, "type": type.rawValue, "name": name, "notes": notes,
                         "favorite": favorite, "reprompt": reprompt ? 1 : 0, "folderId": folderId as Any? ?? NSNull(),
                         "fields": fields.map { field -> Object in
                             ["type": field.kind.rawValue, "name": field.name, "value": field.value,
                              "linkedId": field.linkedId as Any? ?? NSNull()]
                         }]
        switch type {
        case .login:
            let kept = uris.filter { !$0.uri.trimmingCharacters(in: .whitespaces).isEmpty }
            o["username"] = username
            o["password"] = password
            o["totp"] = totp
            o["uris"] = kept.map(\.uri)
            o["match"] = kept.map { $0.match?.rawValue as Any? ?? NSNull() }
        case .card: o["card"] = card
        case .identity: o["identity"] = identity
        case .sshKey: o["sshKey"] = sshKey
        case .note: break
        }
        if organizationId != nil { o["collectionIds"] = collectionIds }
        return o
    }
}

struct WardFolder: Identifiable, Equatable, Hashable, Sendable { var id, name: String }
struct WardCollection: Identifiable, Equatable, Hashable, Sendable { var id, name, organizationId: String }
struct WardAccount: Identifiable, Equatable, Sendable {
    var id, email, server: String
    var host: String { URL(string: server)?.host ?? server }
}
// A change made offline that hasn't reached the server.
struct PendingChange: Identifiable, Equatable, Sendable {
    var id, kind, name, problem: String
    var title: String {
        let what = ["create": "New item", "update": "Edit", "delete": "Move to trash", "restore": "Restore",
                    "archive": "Archive", "unarchive": "Unarchive", "favorite": "Favorite"][kind] ?? kind
        return what + " · " + name
    }
    var explanation: String {
        switch problem {
        case "changed": return "The item changed on the server too."
        case "missing": return "The item no longer exists on the server."
        case "rejected": return "The server refused this change."
        default: return "Waiting to reach the server."
        }
    }
}
struct VaultSnapshot: Sendable {
    var pending: [PendingChange] = []
    var items: [VaultItem] = []
    var folders: [WardFolder] = []
    var collections: [WardCollection] = []
    var accounts: [WardAccount] = []
    var activeAccount: String?
}
struct OneTimeCode: Equatable, Sendable {
    var code: String
    var left, period: Int

    init(code: String, left: Int, period: Int) { (self.code, self.left, self.period) = (code, left, period) }
    init?(secret: String, at date: Date = Date()) {
        guard let d = try? otpDetails(secret, now: date.timeIntervalSince1970) else { return nil }
        self.init(code: d.code, left: d.left, period: d.period)
    }
    // "123 456": easier to read and retype. Copy uses `code`.
    var spaced: String {
        let half = code.count / 2
        return code.prefix(half) + " " + code.dropFirst(half)
    }
}

// MARK: - Settings and health

// MARK: - Filtering

enum VaultFilter: Hashable, Sendable {
    case all, type(ItemType), favorites, folder(String?), collection(String), archived, trash

    static let chips: [VaultFilter] = [.all, .type(.login), .type(.note), .type(.card), .type(.identity), .type(.sshKey), .favorites]

    func admits(_ item: VaultItem) -> Bool {
        switch self {
        case .trash: return item.isTrashed
        case .archived: return item.isArchived
        default: break
        }
        guard !item.isTrashed, !item.isArchived else { return false }
        switch self {
        case .all: return true
        case .type(let type): return item.type == type
        case .favorites: return item.favorite
        case .folder(let id): return item.folderId == id
        case .collection(let id): return item.collectionIds.contains(id)
        case .archived, .trash: return false
        }
    }

    static func apply(_ items: [VaultItem], _ filter: VaultFilter, search: String) -> [VaultItem] {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return items.filter { filter.admits($0) && (query.isEmpty || $0.searchText.contains(query)) }
    }
}

// MARK: - Backend

enum WardHaptic: Sendable { case light, success, error }

protocol WardVaultBackend: Sendable {
    func snapshot() async throws -> VaultSnapshot // list entries need no secrets
    func sync() async throws
    func detail(_ id: String) async throws -> VaultItem // asks for the master password when the item requires it
    func save(_ item: VaultItem) async throws -> String
    func trash(_ id: String) async throws
    func restore(_ id: String) async throws
    func deletePermanently(_ id: String) async throws
    func setArchived(_ id: String, _ archived: Bool) async throws
    func setFavorite(_ id: String, _ favorite: Bool) async throws
    func deletePasskey(_ id: String, credential: String) async throws
    func createFolder(_ name: String) async throws -> WardFolder
    func totp(_ id: String) async throws -> OneTimeCode
    func openSend(noteID: String?) async throws
    func lock() async
    func switchAccount(_ id: String) async throws
    func addAccount() async throws
    func signOut(_ id: String) async throws
    func settings() async -> VaultSettings
    func update(_ settings: VaultSettings) async throws
    func setPIN(_ pin: String?) async throws
    func health() async throws -> VaultHealth
    func exportVault(csv: Bool) async throws -> (data: Data, omitted: Int)
    func importVault(_ data: Data, csv: Bool) async throws
    func renameFolder(_ id: String, _ name: String) async throws
    func deleteFolder(_ id: String) async throws
    func addAttachment(_ id: String, file: URL) async throws
    func attachment(_ id: String, _ attachment: String) async throws -> URL
    func deleteAttachment(_ id: String, _ attachment: String) async throws
    func resolve(_ change: String, keepMine: Bool) async throws
    @MainActor func copy(_ text: String)
    @MainActor func haptic(_ kind: WardHaptic)
}

#if canImport(UIKit)
extension WardVaultBackend {
    // Local only and gone after 30 seconds, like Session's copy.
    @MainActor func copy(_ text: String) {
        UIPasteboard.general.setItems([["public.utf8-plain-text": text]],
                                      options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(30)])
    }
    @MainActor func haptic(_ kind: WardHaptic) {
        switch kind {
        case .light: Haptic.light()
        case .success: Haptic.success()
        case .error: Haptic.error()
        }
    }
}
#endif

// MARK: - Model

enum VaultSheet: Identifiable {
    case edit(VaultItem), generator, settings, file(URL)
    var id: String {
        switch self {
        case .edit(let item): return "edit-" + item.id
        case .generator: return "generator"
        case .settings: return "settings"
        case .file(let url): return "file-" + url.path
        }
    }
}

enum CopyField: Sendable { case username, password, totp, notes }

@MainActor @Observable final class VaultModel {
    enum Phase: Equatable { case locked, loading, open }

    private(set) var phase = Phase.loading
    private(set) var items: [VaultItem] = []
    private(set) var folders: [WardFolder] = []
    private(set) var collections: [WardCollection] = []
    private(set) var accounts: [WardAccount] = []
    private(set) var activeAccount: String?
    private(set) var settings = VaultSettings()
    private(set) var detail: VaultItem? // the selected item with its secrets
    private(set) var syncing = false
    private(set) var saving = false
    var filter = VaultFilter.all
    var search = ""
    var selection: String? {
        didSet { if selection != oldValue { detail = nil } }
    }
    var sheet: VaultSheet?
    var problem: String?
    private(set) var pending: [PendingChange] = []
    // Items ticked for one action on all of them. nil when not selecting.
    var picked: Set<String>?

    @ObservationIgnored let backend: any WardVaultBackend
    // Bumped by lock and account changes, so late answers never put a vault back on screen.
    @ObservationIgnored private var epoch = 0

    init(backend: any WardVaultBackend) { self.backend = backend }

    var visible: [VaultItem] { VaultFilter.apply(items, filter, search: search) }
    var account: WardAccount? { accounts.first { $0.id == activeAccount } }
    func item(_ id: String) -> VaultItem? { items.first { $0.id == id } }
    func folderName(_ id: String?) -> String { folders.first { $0.id == id }?.name ?? "No folder" }

    func load() async {
        let run = epoch
        let stored = await backend.settings()
        guard run == epoch else { return }
        settings = stored
        await reload(run)
    }

    private func reload(_ run: Int) async {
        do {
            let snapshot = try await backend.snapshot()
            guard run == epoch else { return }
            items = snapshot.items.sorted {
                let names = $0.name.localizedCompare($1.name)
                return (names == .orderedSame ? $0.username.localizedCompare($1.username) : names) == .orderedAscending
            }
            folders = snapshot.folders.sorted { $0.name.localizedCompare($1.name) == .orderedAscending }
            collections = snapshot.collections
            accounts = snapshot.accounts
            activeAccount = snapshot.activeAccount
            pending = snapshot.pending
            phase = .open
            if let selection, item(selection) == nil { self.selection = nil }
        } catch {
            fail(error, run)
        }
    }

    // Pull to refresh and live updates.
    func refresh() async {
        guard phase == .open, !syncing else { return }
        let run = epoch
        syncing = true
        defer { if run == epoch { syncing = false } }
        do {
            try await backend.sync()
            guard run == epoch else { return }
            await reload(run)
            if let selection, detail != nil, item(selection)?.revision != detail?.revision { await open(selection) }
        } catch {
            fail(error, run)
        }
    }

    func open(_ id: String) async {
        let run = epoch
        selection = id
        do {
            let full = try await backend.detail(id)
            guard run == epoch, selection == id else { return }
            detail = full
        } catch {
            if run == epoch && selection == id { selection = nil }
            fail(error, run)
        }
    }

    // Everything leaves memory and the screen before the backend is even asked.
    func lock() {
        clear(.locked)
        let backend = backend
        Task { await backend.lock() }
    }
    // For locks that happen elsewhere (timeout, background): clear only.
    func didLock() { clear(.locked) }

    private func clear(_ next: Phase) {
        epoch += 1
        phase = next
        items = []
        folders = []
        collections = []
        pending = []
        picked = nil
        selection = nil
        detail = nil
        sheet = nil
        problem = nil
        search = ""
        filter = .all
        syncing = false
        saving = false
    }

    private func fail(_ error: Error, _ run: Int) {
        guard run == epoch else { return }
        if case Failure.locked = error {
            clear(.locked)
            return
        }
        guard let message = Self.message(error) else { return }
        problem = message
        backend.haptic(.error)
        if phase == .loading { phase = .open }
    }

    // A plain message per failure kind, never built from server text. nil: say nothing.
    static func message(_ error: Error) -> String? {
        if error is CancellationError { return nil }
        guard let failure = error as? Failure else { return "Ward couldn't complete this request." }
        switch failure {
        case .cancelled: return nil
        case .conflict, .changed: return "This item changed. Sync and try again."
        case .rejected: return "The server rejected that email or master password."
        case .network: return "Ward couldn't reach the server. Check your connection."
        case .authentication: return "That password wasn't accepted."
        case .unsupported: return "Ward can't do that with this item."
        default: return "Ward couldn't complete this request."
        }
    }

    // MARK: Actions

    private func act(_ success: WardHaptic = .success, _ work: (any WardVaultBackend) async throws -> Void) async -> Bool {
        guard phase == .open else { return false }
        let run = epoch
        do {
            try await work(backend)
            guard run == epoch else { return false }
            backend.haptic(success)
            await reload(run)
            guard run == epoch else { return false }
            // An item that left this list (archived, trashed) shouldn't stay open beside it.
            if let selection, item(selection).map(filter.admits) != true { self.selection = nil }
            else if let selection, detail != nil { await open(selection) }
            return true
        } catch {
            fail(error, run)
            return false
        }
    }

    func toggleFavorite(_ id: String) async {
        guard let item = item(id), item.edit else { return }
        _ = await act(.light) { try await $0.setFavorite(id, !item.favorite) }
    }
    func setArchived(_ id: String, _ archived: Bool) async { _ = await act { try await $0.setArchived(id, archived) } }
    func trash(_ id: String) async { _ = await act { try await $0.trash(id) } }
    func restore(_ id: String) async { _ = await act { try await $0.restore(id) } }
    func deletePermanently(_ id: String) async { _ = await act { try await $0.deletePermanently(id) } }
    func deletePasskey(_ id: String, credential: String) async {
        _ = await act { try await $0.deletePasskey(id, credential: credential) }
    }

    func newItem(_ type: ItemType = .login) {
        var item = VaultItem(type: type)
        if type == .login { item.uris = [ItemURI()] }
        if case .folder(let id) = filter { item.folderId = id }
        if filter == .favorites { item.favorite = true }
        sheet = .edit(item)
    }
    func edit(_ id: String) async { await withDetail(id) { if $0.edit { self.sheet = .edit($0) } } }
    func clone(_ id: String) async { await withDetail(id) { self.sheet = .edit($0.cloned()) } }

    private func withDetail(_ id: String, _ use: (VaultItem) -> Void) async {
        let run = epoch
        if let detail, detail.id == id { return use(detail) }
        do {
            let full = try await backend.detail(id)
            if run == epoch { use(full) }
        } catch {
            fail(error, run)
        }
    }

    // True when saved; the editor closes then.
    func save(_ draft: VaultItem) async -> Bool {
        if let message = draft.problem {
            problem = message
            return false
        }
        guard !saving else { return false }
        let run = epoch
        saving = true
        defer { if run == epoch { saving = false } }
        var saved = ""
        guard await act(.success, { saved = try await $0.save(draft) }) else { return false }
        sheet = nil
        await open(saved)
        return true
    }

    func createFolder(_ name: String) async -> String? {
        let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return nil }
        let run = epoch
        do {
            let folder = try await backend.createFolder(clean)
            guard run == epoch else { return nil }
            folders = (folders + [folder]).sorted { $0.name.localizedCompare($1.name) == .orderedAscending }
            return folder.id
        } catch {
            fail(error, run)
            return nil
        }
    }

    @discardableResult func copy(_ field: CopyField, of id: String) async -> Bool {
        let run = epoch
        var value: String?
        await withDetail(id) { item in
            switch field {
            case .username: value = item.username
            case .password: value = item.viewPassword ? item.password : nil
            case .totp: value = OneTimeCode(secret: item.totp)?.code
            case .notes: value = item.notes
            }
        }
        guard run == epoch, let value, !value.isEmpty else { return false }
        copy(value)
        return true
    }
    func copy(_ text: String) {
        guard phase == .open else { return }
        backend.copy(text)
        backend.haptic(.success)
    }

    func openSend(noteID: String? = nil) async {
        let run = epoch
        do { try await backend.openSend(noteID: noteID) } catch { fail(error, run) }
    }

    // MARK: Accounts and settings

    func switchAccount(_ id: String) async { await changeAccount { try await $0.switchAccount(id) } }
    func addAccount() async { await changeAccount { try await $0.addAccount() } }
    func signOut(_ id: String) async { await changeAccount { try await $0.signOut(id) } }

    // Another vault: nothing of the last one stays on screen while it loads.
    private func changeAccount(_ work: (any WardVaultBackend) async throws -> Void) async {
        clear(.loading)
        let run = epoch
        do {
            try await work(backend)
            guard run == epoch else { return }
            await reload(run)
        } catch {
            fail(error, run)
            if run == epoch { await reload(run) }
        }
    }

    func update(_ change: (inout VaultSettings) -> Void) async {
        var next = settings
        change(&next)
        guard next != settings else { return }
        let previous = settings, run = epoch
        settings = next
        do { try await backend.update(next) }
        catch {
            if run == epoch { settings = previous }
            fail(error, run)
        }
    }
    func setPIN(_ pin: String?) async {
        let run = epoch
        do {
            try await backend.setPIN(pin)
            if run == epoch { settings.pinEnabled = pin != nil }
        } catch { fail(error, run) }
    }
    func health() async -> VaultHealth? {
        let run = epoch
        do {
            let found = try await backend.health()
            return run == epoch ? found : nil
        } catch { fail(error, run); return nil }
    }
    func exportVault(csv: Bool) async -> (data: Data, omitted: Int)? {
        let run = epoch
        do {
            let file = try await backend.exportVault(csv: csv)
            return run == epoch ? file : nil
        } catch { fail(error, run); return nil }
    }
    func importVault(_ data: Data, csv: Bool) async -> Bool { await act { try await $0.importVault(data, csv: csv) } }
    func renameFolder(_ id: String, _ name: String) async {
        let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        _ = await act { try await $0.renameFolder(id, clean) }
    }
    func deleteFolder(_ id: String) async {
        if filter == .folder(id) { filter = .all }
        _ = await act { try await $0.deleteFolder(id) }
    }
    func addAttachment(_ id: String, file: URL) async { _ = await act { try await $0.addAttachment(id, file: file) } }
    func deleteAttachment(_ id: String, _ attachment: String) async {
        _ = await act { try await $0.deleteAttachment(id, attachment) }
    }
    func openAttachment(_ id: String, _ attachment: String) async {
        let run = epoch
        do {
            let url = try await backend.attachment(id, attachment)
            if run == epoch { sheet = .file(url) }
        } catch { fail(error, run) }
    }
    func resolve(_ change: String, keepMine: Bool) async { _ = await act { try await $0.resolve(change, keepMine: keepMine) } }

    // MARK: Several items at once

    enum Bulk: Equatable { case trash, restore, delete, archive, unarchive, favorite, move(String?) }

    // One at a time, so each is checked against the server. Stops at the first that fails.
    func apply(_ action: Bulk) async {
        guard let picked, !picked.isEmpty else { return }
        let run = epoch
        let chosen = items.filter { picked.contains($0.id) }
        self.picked = nil
        _ = await act { backend in
            for item in chosen {
                switch action {
                case .trash: if item.edit && !item.isTrashed { try await backend.trash(item.id) }
                case .restore: if item.edit && item.isTrashed { try await backend.restore(item.id) }
                case .delete: if item.edit && item.isTrashed { try await backend.deletePermanently(item.id) }
                case .archive: if !item.isTrashed && !item.isArchived { try await backend.setArchived(item.id, true) }
                case .unarchive: if item.isArchived { try await backend.setArchived(item.id, false) }
                case .favorite: if !item.isTrashed && !item.favorite { try await backend.setFavorite(item.id, true) }
                case .move(let folder):
                    if item.edit && !item.isTrashed {
                        var full = try await backend.detail(item.id)
                        full.folderId = folder
                        _ = try await backend.save(full)
                    }
                }
            }
        }
        // Whatever did go through shows.
        if run == epoch { await reload(run) }
    }
}

// MARK: - Sample backend

// A vault in memory with made-up data, for previews and tests. Never used by the app.
@MainActor final class SampleVaultBackend: WardVaultBackend {
    var items: [VaultItem]
    var folders: [WardFolder]
    var accounts: [WardAccount]
    var active: String
    var stored = VaultSettings()
    var copied: [String] = []
    var haptics: [WardHaptic] = []
    var failure: Failure?
    var beforeAnswer: (() async -> Void)? // lets a test hold answers back
    private(set) var locked = false
    private var counter = 0

    init(items: [VaultItem] = SampleVaultBackend.sampleItems, folders: [WardFolder] = SampleVaultBackend.sampleFolders) {
        self.items = items
        self.folders = folders
        accounts = [WardAccount(id: "a1", email: "sam@example.com", server: "https://vault.example.com"),
                    WardAccount(id: "a2", email: "work@example.com", server: "https://vault.example.org")]
        active = "a1"
    }

    private func gate() throws {
        if let failure { throw failure }
        if locked { throw Failure.locked }
    }
    private func change(_ id: String, _ edit: (inout VaultItem) -> Void) throws {
        try gate()
        guard let i = items.firstIndex(where: { $0.id == id }) else { throw Failure.changed }
        guard items[i].edit else { throw Failure.unsupported }
        edit(&items[i])
        items[i].revision = stamp()
    }
    private func stamp() -> String {
        counter += 1
        return "r\(counter)"
    }
    private var now: String { ISO8601DateFormatter().string(from: Date()) }

    func snapshot() async throws -> VaultSnapshot {
        try gate()
        await beforeAnswer?()
        // Like the real list: no passwords, notes or other secrets.
        let listed = items.map { item -> VaultItem in
            var entry = item
            entry.hasTotp = !item.totp.isEmpty
            entry.password = ""; entry.totp = ""; entry.notes = ""
            entry.fields = []; entry.history = []; entry.sshKey.removeValue(forKey: "privateKey")
            entry.card.removeValue(forKey: "code")
            return entry
        }
        return VaultSnapshot(items: listed, folders: folders, accounts: accounts, activeAccount: active)
    }
    func sync() async throws { try gate() }
    func detail(_ id: String) async throws -> VaultItem {
        try gate()
        await beforeAnswer?()
        guard let item = items.first(where: { $0.id == id }) else { throw Failure.changed }
        return item
    }
    func save(_ item: VaultItem) async throws -> String {
        try gate()
        var next = item
        next.revision = stamp()
        if item.isNew {
            next.id = UUID().uuidString
            items.append(next)
            return next.id
        }
        guard let i = items.firstIndex(where: { $0.id == item.id }), items[i].revision == item.revision else { throw Failure.conflict }
        let old = items[i].password
        if !old.isEmpty && old != item.password {
            next.history = Array(([PasswordHistoryEntry(password: old, date: now)] + items[i].history).prefix(5))
        }
        items[i] = next
        return next.id
    }
    func trash(_ id: String) async throws { let date = now; try change(id) { $0.deletedDate = date } }
    func restore(_ id: String) async throws { try change(id) { $0.deletedDate = nil } }
    func deletePermanently(_ id: String) async throws {
        try gate()
        guard items.contains(where: { $0.id == id && $0.isTrashed }) else { throw Failure.unsupported }
        items.removeAll { $0.id == id }
    }
    func setArchived(_ id: String, _ archived: Bool) async throws {
        let date = now
        try change(id) { $0.archivedDate = archived ? date : nil }
    }
    func setFavorite(_ id: String, _ favorite: Bool) async throws { try change(id) { $0.favorite = favorite } }
    func deletePasskey(_ id: String, credential: String) async throws {
        try change(id) { $0.passkeys.removeAll { $0.id == credential } }
    }
    func createFolder(_ name: String) async throws -> WardFolder {
        try gate()
        let folder = WardFolder(id: UUID().uuidString, name: name)
        folders.append(folder)
        return folder
    }
    func totp(_ id: String) async throws -> OneTimeCode {
        guard let code = OneTimeCode(secret: try await detail(id).totp) else { throw Failure.invalid }
        return code
    }
    func openSend(noteID: String?) async throws { try gate() }
    func lock() async { locked = true }
    func unlock() { locked = false }
    func switchAccount(_ id: String) async throws {
        try gate()
        guard accounts.contains(where: { $0.id == id }) else { throw Failure.changed }
        active = id
    }
    func addAccount() async throws { try gate() }
    func signOut(_ id: String) async throws {
        try gate()
        accounts.removeAll { $0.id == id }
        if active == id { active = accounts.first?.id ?? "" }
    }
    func settings() async -> VaultSettings { stored }
    func update(_ settings: VaultSettings) async throws { try gate(); stored = settings }
    func setPIN(_ pin: String?) async throws { try gate(); stored.pinEnabled = pin != nil }
    func health() async throws -> VaultHealth {
        try gate()
        let entries = items.filter { $0.type == .login && $0.password == "admin" }
            .map { VaultHealth.Entry(id: $0.id, name: $0.name, username: $0.username) }
        return VaultHealth(checked: items.count, weak: entries.map { .init(entry: $0, reason: .common) }, reused: [],
                           insecure: entries, missingTwoFactor: [])
    }
    func exportVault(csv: Bool) async throws -> (data: Data, omitted: Int) { try gate(); return (Data("{}".utf8), 0) }
    func importVault(_ data: Data, csv: Bool) async throws { try gate() }
    func renameFolder(_ id: String, _ name: String) async throws {
        try gate()
        if let i = folders.firstIndex(where: { $0.id == id }) { folders[i].name = name }
    }
    func deleteFolder(_ id: String) async throws {
        try gate()
        folders.removeAll { $0.id == id }
        for i in items.indices where items[i].folderId == id { items[i].folderId = nil }
    }
    func addAttachment(_ id: String, file: URL) async throws {
        try change(id) { $0.attachments.append(AttachmentInfo(id: UUID().uuidString, fileName: file.lastPathComponent, sizeName: "1 KB", size: 1024)) }
    }
    func attachment(_ id: String, _ attachment: String) async throws -> URL { try gate(); throw Failure.unsupported }
    func deleteAttachment(_ id: String, _ attachment: String) async throws {
        try change(id) { $0.attachments.removeAll { $0.id == attachment } }
    }
    func resolve(_ change: String, keepMine: Bool) async throws { try gate() }
    func copy(_ text: String) { copied.append(text) }
    func haptic(_ kind: WardHaptic) { haptics.append(kind) }

    nonisolated static let sampleFolders = [WardFolder(id: "f1", name: "Home"), WardFolder(id: "f2", name: "Work")]
    nonisolated static var sampleItems: [VaultItem] {
        func make(_ id: String, _ type: ItemType, _ name: String, _ edit: (inout VaultItem) -> Void) -> VaultItem {
            var item = VaultItem(type: type)
            item.id = id
            item.name = name
            item.revision = "r0"
            edit(&item)
            return item
        }
        return [
            make("1", .login, "GitHub") {
                $0.username = "sam@example.com"; $0.password = "correct-Horse7-battery-staple"
                $0.totp = "JBSWY3DPEHPK3PXP"; $0.favorite = true; $0.folderId = "f2"
                $0.uris = [ItemURI(uri: "https://github.com/login")]
                $0.fields = [CustomField(kind: .hidden, name: "Recovery code", value: "sample-recovery")]
                $0.history = [PasswordHistoryEntry(password: "old-sample", date: "2026-06-07T12:00:00Z")]
                $0.passkeys = [PasskeyInfo(id: "k1", rpId: "github.com", userName: "sam", created: "2026-06-07T12:00:00Z")]
            },
            make("2", .login, "Router") { $0.username = "admin"; $0.password = "admin"; $0.folderId = "f1"
                $0.uris = [ItemURI(uri: "http://192.0.2.1", match: .host)] },
            make("3", .note, "Wi-Fi") { $0.notes = "Guest network: example"; $0.folderId = "f1" },
            make("4", .card, "Everyday card") {
                $0.card = ["cardholderName": "Sam Example", "brand": "Visa", "number": "4111111111111111",
                           "expMonth": "03", "expYear": "2029", "code": "123"]
            },
            make("5", .identity, "Sam Example") {
                $0.identity = ["firstName": "Sam", "lastName": "Example", "email": "sam@example.com", "city": "Austin"]
            },
            make("6", .sshKey, "Build server") {
                $0.sshKey = ["publicKey": "ssh-ed25519 AAAAsample sam@example.com", "privateKey": "sample-private-key",
                             "keyFingerprint": "SHA256:sample"]
            },
            make("7", .login, "Old forum") { $0.username = "sam"; $0.archivedDate = "2026-01-02T00:00:00Z" },
            make("8", .login, "Closed account") { $0.username = "sam"; $0.deletedDate = "2026-12-01T00:00:00Z" },
        ]
    }
}
