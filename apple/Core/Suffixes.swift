import Foundation

// The registrable domain by Ward's public suffix list. project.py writes
// psl.txt from vendor/public_suffix_list.js, one rule per line. Searching the
// mapped file costs a few lookups per page and no memory in the extensions.
enum Suffixes {
    private static let rules: Data = {
        guard let url = Bundle.main.url(forResource:"psl",withExtension:"txt") else { return Data() }
        return (try? Data(contentsOf:url,options:.alwaysMapped)) ?? Data()
    }()
    private static func has(_ rule: String) -> Bool {
        let line = Array(("\n"+rule+"\n").utf8)
        return rules.withUnsafeBytes { memmem($0.baseAddress!,$0.count,line,line.count) != nil }
    }
    static func registrable(_ name: String) -> String {
        let host = name.hasSuffix(".") ? String(name.dropLast()) : name
        // Without the list only the exact host matches.
        guard !rules.isEmpty, !host.contains(":"), host.contains(where:{ !$0.isNumber && $0 != "." }) else { return host }
        let labels = host.split(separator:".",omittingEmptySubsequences:false)
        var suffix = 1
        for i in labels.indices {
            let rule = labels[i...].joined(separator:"."), count = labels.count-i
            if has("!"+rule) { suffix = count-1; break }
            if has(rule) { suffix = max(suffix,count) }
            if i > 0, has("*."+rule) { suffix = max(suffix,count+1) }
        }
        return labels.count <= suffix ? host : labels.suffix(suffix+1).joined(separator:".")
    }
}
