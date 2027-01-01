import Foundation

// A local look at the open vault. No network, and the report never holds a password.
struct VaultHealth: Sendable {
    enum Kind: Int, CaseIterable, Comparable, Sendable {
        // In order of urgency.
        case reused, weak, insecureURL, missingTwoFactor
        static func < (a: Kind, b: Kind) -> Bool { a.rawValue < b.rawValue }
    }
    enum Weakness: Equatable, Sendable { case common, short, predictable, containsUsername }
    struct Entry: Identifiable, Equatable, Sendable {
        let id, name, username: String
    }
    struct Weak: Equatable, Sendable {
        let entry: Entry
        let reason: Weakness
    }
    struct Finding: Identifiable, Equatable, Sendable {
        let kind: Kind
        let entry: Entry
        var id: String { "\(kind.rawValue):\(entry.id)" }
    }

    // Logins looked at.
    let checked: Int
    let weak: [Weak]
    // Each cluster shares one password; largest first.
    let reused: [[Entry]]
    let insecure: [Entry]
    // A password with neither a saved one-time code nor a passkey. Ward can't
    // know whether the site offers either without asking the network.
    let missingTwoFactor: [Entry]

    var findings: [Finding] {
        let groups: [(Kind, [Entry])] = [(.reused, reused.flatMap { $0 }), (.weak, weak.map(\.entry)),
                                         (.insecureURL, insecure), (.missingTwoFactor, missingTwoFactor)]
        return groups.flatMap { kind, entries in entries.map { Finding(kind:kind, entry:$0) } }
    }
    func count(_ kind: Kind) -> Int { findings.filter { $0.kind == kind }.count }

    private static let common: Set<String> = [
        "password","password1","password123","passw0rd","p@ssw0rd","123456","1234567","12345678","123456789","1234567890",
        "qwerty","qwerty123","qwertyuiop","111111","000000","123123","abc123","iloveyou","admin","admin123","welcome",
        "welcome1","letmein","monkey","dragon","sunshine","princess","football","baseball","trustno1","changeme","master",
        "superman","1q2w3e4r","zaq12wsx","asdfghjkl","hello123","freedom","whatever","secret",
    ]

    // A plain estimate, not a cracking model: list, length, variety, and runs.
    static func weakness(_ password: String, username: String = "") -> Weakness? {
        let lower = password.lowercased()
        // As on the desktop: a common word stays common with digits and symbols around it, or as p@ssw0rd.
        let plain = lower.trimmingCharacters(in:CharacterSet.letters.inverted)
        let word = String(plain.map { ["@":"a","4":"a","0":"o","$":"s","5":"s","3":"e"][$0] ?? $0 })
        if common.contains(lower) || common.contains(plain) || common.contains(word) { return .common }
        if password.count < 8 { return .short }
        let name = username.lowercased().split(separator:"@").first.map(String.init) ?? ""
        if name.count >= 4 && lower.contains(name) { return .containsUsername }
        // Characters that continue a repeat or a sequence (aaaa, 1234, dcba) add nothing.
        let codes = lower.unicodeScalars.map { Int($0.value) }
        var length = codes.count
        for i in codes.indices.dropFirst(2) {
            let step = codes[i] - codes[i - 1]
            if abs(step) <= 1 && step == codes[i - 1] - codes[i - 2] { length -= 1 }
        }
        var pool = 0
        if password.contains(where:{ $0.isLowercase }) { pool += 26 }
        if password.contains(where:{ $0.isUppercase }) { pool += 26 }
        if password.contains(where:{ $0.isNumber }) { pool += 10 }
        if password.contains(where:{ !$0.isLetter && !$0.isNumber }) { pool += 33 }
        if password.contains(where:{ $0.isLetter && !$0.isLowercase && !$0.isUppercase }) { pool += 100 }
        return Double(length) * log2(Double(max(pool, 10))) < 45 ? .predictable : nil
    }

    // Like the list itself, a damaged record is skipped. Items whose password
    // this account may not view, and archived items, are not judged.
    static func analyze(_ items: [Item]) -> VaultHealth {
        var checked = 0, weak = [Weak](), insecure = [Entry](), missing = [Entry]()
        var byPassword = [String: [Entry]]()
        for item in items where item.type == 1 && item.raw["viewPassword"] as? Bool != false && !(item.raw["archivedDate"] is String) {
            guard let password = try? item.key.text(item.login.str("password")) else { continue }
            checked += 1
            let entry = Entry(id:item.id, name:item.summary.str("name"), username:item.summary.str("username"))
            if item.uris.contains(where:{ $0.trimmingCharacters(in:.whitespaces).lowercased().hasPrefix("http://") }) {
                insecure.append(entry)
            }
            guard !password.isEmpty else { continue }
            byPassword[password, default:[]].append(entry)
            if let reason = weakness(password, username:entry.username) { weak.append(Weak(entry:entry, reason:reason)) }
            if item.login.str("totp").isEmpty && item.login.rows("fido2Credentials").isEmpty { missing.append(entry) }
        }
        func before(_ a: Entry, _ b: Entry) -> Bool {
            let order = a.name.localizedCaseInsensitiveCompare(b.name)
            return order == .orderedSame ? (a.username, a.id) < (b.username, b.id) : order == .orderedAscending
        }
        let clusters = byPassword.values.filter { $0.count > 1 }.map { $0.sorted(by:before) }
            .sorted { $0.count != $1.count ? $0.count > $1.count : before($0[0], $1[0]) }
        return VaultHealth(checked:checked, weak:weak.sorted { before($0.entry, $1.entry) }, reused:clusters,
                           insecure:insecure.sorted(by:before), missingTwoFactor:missing.sorted(by:before))
    }
}
