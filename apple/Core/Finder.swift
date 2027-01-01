import Foundation

// One login AutoFill can offer. A match is for the site or app that asked;
// anything else is only filled when picked by hand.
struct Candidate {
    let item: Item
    let match: Bool
    let sites: [String]
}

extension Vault {
    // Matches first, then the rest, both in Ward's order.
    func candidates(_ pages: [Site], code: Bool) -> [Candidate] {
        let all = active.filter { $0.allowed && $0.type == 1 && !$0.login.str(code ? "totp" : "password").isEmpty }
            .map { item in Candidate(item:item,match:pages.contains(where:item.matches),sites:item.uris.filter { !$0.isEmpty }.map(Site.label)) }
        return all.filter(\.match) + all.filter { !$0.match }
    }
}

extension Site {
    // A saved address as shown in a row: the host and port as typed.
    static func label(_ uri: String) -> String {
        let rest = uri.range(of:"^[a-z][a-z0-9_+.-]*://",options:[.regularExpression,.caseInsensitive]).map { uri[$0.upperBound...] } ?? uri[...]
        let host = rest.prefix { !"/?#".contains($0) }
        return (host.split(separator:"@").last.map(String.init) ?? uri).lowercased()
    }
    // A name iOS gives for an app or a passkey: only a host, nothing around it.
    static func named(_ host: String) -> Site? {
        guard !host.isEmpty, !host.contains(where:{ "/\\:@?#%".contains($0) || $0.isWhitespace }) else { return nil }
        return try? Site("https://"+host)
    }
}

// Every word must appear somewhere in a row. Case and accents don't matter.
// Rows are folded once, so a keystroke only compares.
struct Finder {
    private let rows: [NSString]
    init(_ rows: [[String]]) { self.rows = rows.map { Self.fold($0.joined(separator:"\n")) as NSString } }
    static func fold(_ text: String) -> String {
        text.folding(options:[.caseInsensitive,.diacriticInsensitive,.widthInsensitive],locale:nil)
    }
    static func words(_ query: String) -> [String] { fold(query).split(whereSeparator:\.isWhitespace).map(String.init) }
    func find(_ query: String) -> [Int] {
        let words = Self.words(query)
        return rows.indices.filter { n in words.allSatisfy { rows[n].range(of:$0,options:.literal).location != NSNotFound } }
    }
}
