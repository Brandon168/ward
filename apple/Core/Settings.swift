import CryptoKit
import Foundation

enum URIMatch: Int, CaseIterable, Codable, Sendable {
    case domain = 0, host = 1, startsWith = 2, exact = 3, regex = 4, never = 5
    var title: String {
        switch self {
        case .domain: return "Base domain"
        case .host: return "Host"
        case .startsWith: return "Starts with"
        case .exact: return "Exact"
        case .regex: return "Regular expression"
        case .never: return "Never"
        }
    }
}

enum Appearance: String, CaseIterable, Codable, Sendable {
    case system, light, dark
    var title: String { rawValue.capitalized }
}

enum LockTimeout: Int, CaseIterable, Codable, Sendable {
    case oneMinute = 60, twoMinutes = 120, fiveMinutes = 300, fifteenMinutes = 900, thirtyMinutes = 1800, oneHour = 3600
    var title: String {
        if self == .oneHour { return "1 hour" }
        return rawValue == 60 ? "1 minute" : "\(rawValue / 60) minutes"
    }
}

struct VaultSettings: Equatable, Codable, Sendable {
    var biometrics = true
    var pinEnabled = false
    var lockTimeout = LockTimeout.twoMinutes // Session's deadline today
    var lockOnBackground = true
    var defaultMatch = URIMatch.domain
    var blockedDomains: [String] = []
    var appearance = Appearance.system

    var rules: MatchRules { MatchRules(defaultMatch:defaultMatch.rawValue,blocked:blockedDomains) }

    // "https://Example.com/login" and "example.com" block the same site.
    static func blockedHost(_ input: String) -> String? {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !text.isEmpty, !text.contains(" ") else { return nil }
        let host = URL(string: text.contains("://") ? text : "https://" + text)?.host
        return host?.isEmpty == false ? host : nil
    }
}

// A record from an older Ward lacks newer settings: take their defaults, keep the rest (the blocked sites above all).
extension VaultSettings {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy:CodingKeys.self)
        func value<T: Decodable>(_ key: CodingKeys, _ fallback: T) -> T { (try? values.decodeIfPresent(T.self,forKey:key)) ?? fallback }
        self.init()
        biometrics = value(.biometrics,biometrics)
        pinEnabled = value(.pinEnabled,pinEnabled)
        lockTimeout = value(.lockTimeout,lockTimeout)
        lockOnBackground = value(.lockOnBackground,lockOnBackground)
        defaultMatch = value(.defaultMatch,defaultMatch)
        blockedDomains = value(.blockedDomains,blockedDomains)
        appearance = value(.appearance,appearance)
    }
}

extension Snapshot {
    // Blocked sites and matching are for every account; a snapshot may hold what they were when it was last opened.
    func ruled(_ store: Storage) -> Snapshot {
        var state = self
        state.rules = store.settings().rules
        return state
    }
}

extension Storage {
    private var settingsFile: SealedFile {
        SealedFile(url:root.appendingPathComponent("ward.settings"), key:key, purpose:"ward.settings.v1")
    }
    // An unreadable record means the defaults, which are the stricter choices.
    func settings() -> VaultSettings {
        guard let data = try? settingsFile.read(Data.self),
              let stored = try? JSONDecoder().decode(VaultSettings.self, from:data) else { return VaultSettings() }
        return stored
    }
    func save(_ settings: VaultSettings) throws {
        let data = try JSONEncoder().encode(settings)
        try settingsFile.update(Data.self) { $0 = data }
    }
}
