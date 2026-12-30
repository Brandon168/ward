import Foundation

// Ward's design system (docs/design/SYSTEM.md) in SwiftUI. Colours come from Gate, which project.py already
// checks against popup.css, so there is no second copy to drift.

// The popup's avatar colours and pick (popup.js PALETTE and hue): the same item has the same colour everywhere.
enum AvatarPalette {
    static let colors: [UInt32] = [0x2f6fec, 0xe2553f, 0x16a34a, 0x9333ea, 0xea8a0c, 0x0891b2, 0xdb2777, 0x4b5563]

    static func color(for name: String) -> UInt32 {
        // JavaScript sums the first UTF-16 unit of each code point.
        let sum = (name.isEmpty ? "?" : name).unicodeScalars.reduce(0) { $0 + Int(String($1).utf16.first ?? 0) }
        return colors[sum % colors.count]
    }
    static func initial(for name: String) -> String {
        name.trimmingCharacters(in: .whitespacesAndNewlines).first.map { String($0).uppercased() } ?? "?"
    }
}

extension DuoLayout {
    // Two columns only where both have room in both directions: an unfolded Duo, not a closed one on its side.
    var usesSplit: Bool { width >= 600 && height >= 600 }
    var usesRail: Bool { !railSide.isEmpty }
    var usesBand: Bool { bandLift > 0 }
}

#if os(iOS)
import SwiftUI
import UIKit

enum WardPalette {
    static let bg = Color(uiColor: Gate.bg)
    static let panel = Color(uiColor: Gate.panel)
    static let raised = Color(uiColor: Gate.raised)
    static let fg = Color(uiColor: Gate.fg)
    static let muted = Color(uiColor: Gate.muted)
    static let line = Color(uiColor: Gate.line)
    static let accent = Color(uiColor: Gate.accent)
    static let ok = Color(uiColor: Gate.ok)
    static let err = Color(uiColor: Gate.err)
    // Grouped lists: the window is the panel tone, rows sit on the background tone in light and raised in dark.
    static let groupedBg = Color(uiColor: UIColor { $0.userInterfaceStyle == .light ? Gate.panel.resolvedColor(with: $0) : Gate.bg.resolvedColor(with: $0) })
    static let row = Color(uiColor: UIColor { $0.userInterfaceStyle == .light ? Gate.bg.resolvedColor(with: $0) : Gate.panel.resolvedColor(with: $0) })

    static func hex(_ value: UInt32) -> Color {
        Color(red: Double(value >> 16 & 255) / 255, green: Double(value >> 8 & 255) / 255, blue: Double(value & 255) / 255)
    }
    static func strength(_ s: PasswordStrength) -> Color {
        switch s {
        case .weak: return err
        case .fair: return accent
        case .strong: return ok
        }
    }
}

extension Notification.Name {
    static let wardDismissSearch = Notification.Name("ward.dismissSearch")
}

@MainActor
func dismissKeyboard() {
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    NotificationCenter.default.post(name: .wardDismissSearch, object: nil)
}

// Marks a SwiftUI search container (such as the Duo open-portrait search pill) so tapping its
// icon, padding, or clear button does not trigger tap-outside keyboard dismissal.
@MainActor
final class KeyboardKeepView: UIView {
    static let live = NSHashTable<UIView>.weakObjects()
    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil { Self.live.add(self) } else { Self.live.remove(self) }
    }
    static func contains(_ touch: UITouch) -> Bool {
        for view in live.allObjects {
            guard view.window != nil, !view.isHidden, view.alpha > 0 else { continue }
            if view.bounds.contains(touch.location(in: view)) { return true }
        }
        return false
    }
}

struct KeyboardKeepAnchor: UIViewRepresentable {
    func makeUIView(context: Context) -> KeyboardKeepView {
        let view = KeyboardKeepView()
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = false
        return view
    }
    func updateUIView(_ uiView: KeyboardKeepView, context: Context) {}
}

extension View {
    // A grouped list or form in Ward's surfaces.
    func wardGrouped() -> some View {
        scrollContentBackground(.hidden)
            .scrollDismissesKeyboard(.immediately)
            .background(WardPalette.groupedBg.ignoresSafeArea())
    }
    @ViewBuilder func wardBandTopMargin(_ active: Bool) -> some View {
        if active { contentMargins(.top, 10, for: .scrollContent) } else { self }
    }
    func wardRow() -> some View { listRowBackground(WardPalette.row) }
    func wardAppearance(_ appearance: Appearance) -> some View {
        preferredColorScheme(appearance == .system ? nil : appearance == .light ? .light : .dark)
    }
}

// 28 pt in lists, 40 pt at the head of an item. Logins show their initial; the other types show their icon.
struct WardAvatar: View {
    let name: String
    var type = ItemType.login
    var big = false
    @ScaledMetric(relativeTo: .body) private var scale = 1.0

    private var fill: Color {
        switch type {
        case .login: return WardPalette.hex(AvatarPalette.color(for: name))
        case .card: return WardPalette.hex(0x374151)
        case .identity: return WardPalette.hex(0x0891b2)
        case .note: return WardPalette.hex(0x6b7280)
        case .sshKey: return WardPalette.hex(0x4b5563)
        }
    }
    var body: some View {
        let side = (big ? 40 : 28) * min(scale, 1.4)
        RoundedRectangle(cornerRadius: big ? 10 : 7, style: .continuous)
            .fill(fill)
            .frame(width: side, height: side)
            .overlay {
                Group {
                    if type == .login { Text(AvatarPalette.initial(for: name)).fontWeight(.bold) }
                    else { Image(systemName: type.symbol) }
                }
                .font(.system(size: side * 0.48, weight: .semibold))
                .foregroundStyle(.white)
            }
            .accessibilityHidden(true)
    }
}

// Seconds left in a one-time code's window: a ring that drains, red for the last five.
struct TOTPRing: View {
    let secret: String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: reduceMotion ? 1 : 1.0 / 20)) { timeline in
            if let code = OneTimeCode(secret: secret, at: timeline.date) {
                let now = timeline.date.timeIntervalSince1970
                let period = Double(code.period)
                let left = reduceMotion ? Double(code.left) : period - now.truncatingRemainder(dividingBy: period)
                ZStack {
                    Circle().stroke(WardPalette.line, lineWidth: 3)
                    Circle().trim(from: 0, to: left / period)
                        .stroke(code.left <= 5 ? WardPalette.err : WardPalette.accent,
                                style: StrokeStyle(lineWidth: 3, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                    Text("\(code.left)")
                        .font(.system(size: 10, weight: .semibold).monospacedDigit())
                        .foregroundStyle(WardPalette.muted)
                }
                .frame(width: 26, height: 26)
                .accessibilityElement()
                .accessibilityLabel("\(code.left) seconds left")
            }
        }
    }
}

// Copies, then shows a green checkmark for a moment. The model fires the haptic.
struct CopyButton: View {
    let label: String
    let action: () async -> Bool
    @State private var copied = false
    @State private var reset: Task<Void, Never>?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(_ label: String, action: @escaping () async -> Bool) {
        self.label = label
        self.action = action
    }

    var body: some View {
        Button {
            Task {
                guard await action() else { return }
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) { copied = true }
                reset?.cancel()
                reset = Task {
                    try? await Task.sleep(for: .milliseconds(1150))
                    if !Task.isCancelled { withAnimation(reduceMotion ? nil : .linear(duration: 0.1)) { copied = false } }
                }
            }
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .contentTransition(reduceMotion ? .identity : .symbolEffect(.replace))
                .foregroundStyle(copied ? WardPalette.ok : WardPalette.accent)
                .frame(width: 36, height: 36)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(copied ? "Copied" : label)
    }
}

struct RevealButton: View {
    @Binding var shown: Bool
    let label: String
    var body: some View {
        Button {
            withAnimation(.easeOut(duration: 0.14)) { shown.toggle() }
        } label: {
            Image(systemName: shown ? "eye.slash" : "eye")
                .frame(width: 36, height: 36)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(shown ? "Hide \(label)" : "Show \(label)")
    }
}

// The extension's colouring of generated and revealed secrets: digits in the accent, symbols in red.
func coloredSecret(_ value: String) -> AttributedString {
    var out = AttributedString()
    for character in value {
        var piece = AttributedString(String(character))
        if character.isNumber { piece.foregroundColor = WardPalette.accent }
        else if !character.isLetter && !character.isWhitespace { piece.foregroundColor = WardPalette.err }
        else { piece.foregroundColor = WardPalette.fg }
        out += piece
    }
    return out
}

struct StrengthMeter: View {
    let bits: Int
    var body: some View {
        let strength = PasswordStrength(bits: bits)
        VStack(alignment: .leading, spacing: 4) {
            GeometryReader { proxy in
                ZStack(alignment: .leading) {
                    Capsule().fill(WardPalette.line)
                    Capsule().fill(WardPalette.strength(strength))
                        .frame(width: proxy.size.width * min(1, Double(bits) / 100))
                }
            }
            .frame(height: 4)
            Text("\(strength.label) · about \(bits) bits")
                .font(.caption)
                .foregroundStyle(WardPalette.muted)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Strength: \(strength.label), about \(bits) bits")
    }
}

// MARK: - iPhone Duo

private struct DuoLayoutKey: EnvironmentKey {
    static let defaultValue = DuoLayout(width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0)
}
extension EnvironmentValues {
    var duoLayout: DuoLayout {
        get { self[DuoLayoutKey.self] }
        set { self[DuoLayoutKey.self] = newValue }
    }
}

// Measures the window, its safe area and (iOS 27.1+) the clock and camera cutouts, and hands the result down.
private struct DuoLayoutReader: ViewModifier {
    private struct Window: Equatable {
        var width = 0.0, height = 0.0, top = 0.0, right = 0.0, bottom = 0.0, left = 0.0
    }
    @State private var window = Window()
    @State private var occlusions: [DuoLayout.Box] = []

    func body(content: Content) -> some View {
        content
            .environment(\.duoLayout, DuoLayout(width: window.width, height: window.height, top: window.top, right: window.right,
                                                bottom: window.bottom, left: window.left, occlusions: occlusions))
            // Measured behind the content, so the content still moves out of the keyboard's way while the
            // measurement ignores it: a keyboard is not a change of device shape.
            .background {
                Color.clear
                    .onGeometryChange(for: Window.self) { proxy in
                        let insets = proxy.safeAreaInsets
                        return Window(width: proxy.size.width + insets.leading + insets.trailing,
                                      height: proxy.size.height + insets.top + insets.bottom,
                                      top: insets.top, right: insets.trailing, bottom: insets.bottom, left: insets.leading)
                    } action: { window = $0 }
                    .ignoresSafeArea(.keyboard)
            }
            .background {
                Color.clear
                    .onGeometryChange(for: [DuoLayout.Box].self) { proxy in
                        guard #available(iOS 27.1, *) else { return [] }
                        return proxy.reservedRegions(kind: .occlusion)
                            .filter { $0.isActive && !$0.frame.isEmpty }
                            .map { DuoLayout.Box(minX: $0.frame.minX, minY: $0.frame.minY, maxX: $0.frame.maxX, maxY: $0.frame.maxY) }
                    } action: { occlusions = $0 }
                    .ignoresSafeArea()
            }
    }
}
extension View {
    func wardDuoLayout() -> some View { modifier(DuoLayoutReader()) }
}

// The closed Duo's side gutter as an action column, clear of the clock and camera.
struct WardRail<Content: View>: View {
    let layout: DuoLayout
    @ViewBuilder let content: Content

    var body: some View {
        VStack(spacing: 8) { content }
            .labelStyle(.iconOnly)
            .font(.system(size: 19, weight: .medium))
            .frame(width: layout.railWidth, alignment: .top)
            .frame(maxHeight: max(0, layout.height - layout.railTop - layout.railBottom), alignment: .top)
            .padding(.top, layout.railTop)
            .frame(maxWidth: .infinity, maxHeight: .infinity,
                   alignment: layout.railSide == "right" ? .topTrailing : .topLeading)
            .ignoresSafeArea()
    }
}

// A round 44 pt button for the rail and the lifted top bar.
struct WardIconStyle: ButtonStyle {
    var prominent = false
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .frame(width: 44, height: 44)
            .background(prominent ? WardPalette.accent : WardPalette.raised, in: Circle())
            .foregroundStyle(prominent ? .white : WardPalette.fg)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
            .contentShape(Circle())
    }
}
#endif
