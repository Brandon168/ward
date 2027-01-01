import Foundation

// Apple passwordrules. Offer only candidates that satisfy the supported
// rules. Swift's default SystemRandomNumberGenerator uses the system CSPRNG.
func generate(_ rules: [String], symbols: Bool) throws -> String {
    let groups = ["upper":"ABCDEFGHJKLMNPQRSTUVWXYZ","lower":"abcdefghijkmnopqrstuvwxyz",
                  "digit":"23456789","special":"!@#$%*-_"]
    var required = [Set<Character>]()
    var allowed = Set(groups.values.joined())
    if !symbols { allowed.subtract(groups["special"]!) }
    var minimum = 16, maximum = 128, repeatLimit = 128
    for rule in rules {
        for part in rule.split(separator:";") {
            let pair = part.split(separator:":",maxSplits:1).map { $0.trimmingCharacters(in:.whitespaces) }
            guard pair.count == 2 else { throw Failure.unsupported }
            switch pair[0] {
            case "minlength": minimum = max(minimum,Int(pair[1]) ?? 129)
            case "maxlength": maximum = min(maximum,Int(pair[1]) ?? 0)
            case "max-consecutive": repeatLimit = min(repeatLimit,Int(pair[1]) ?? 0)
            case "allowed","required":
                var chars = Set<Character>()
                for value in pair[1].split(separator:",") {
                    let name = value.trimmingCharacters(in:.whitespaces)
                    if let group = groups[name] { chars.formUnion(group) }
                    else if name.hasPrefix("[") && name.hasSuffix("]") { chars.formUnion(name.dropFirst().dropLast()) }
                    else if name == "ascii-printable" || name == "unicode" { chars.formUnion(allowed) }
                    else { throw Failure.unsupported }
                }
                if pair[0] == "allowed" { allowed.formIntersection(chars) }
                else { required.append(chars) }
            default: throw Failure.unsupported
            }
        }
    }
    guard minimum <= maximum, repeatLimit > 0, allowed.count >= 26 else { throw Failure.unsupported }
    let length = max(minimum,min(24,maximum))
    let sets = required.map { $0.intersection(allowed) } + groups.values.map { allowed.intersection($0) }.filter { !$0.isEmpty }
    for _ in 0..<32 {
        var result = [Character]()
        for set in sets where set.isDisjoint(with:result) {
            guard let c = set.randomElement() else { throw Failure.unsupported }
            result.append(c)
        }
        // A page's rules may ask for a few kinds of character, never spell out the password.
        if result.count > length - 8 { throw Failure.unsupported }
        while result.count < length { result.append(allowed.randomElement()!) }
        result.shuffle()
        var run = 1
        for i in 1..<length {
            run = result[i-1] == result[i] ? run+1 : 1
            if run > repeatLimit { break }
        }
        if run <= repeatLimit { return String(result) }
    }
    throw Failure.invalid
}
