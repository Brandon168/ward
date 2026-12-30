#if os(iOS)
import SwiftUI

extension GeneratorOptions.Kind: Identifiable {
    var id: String { rawValue }
    var title: String { rawValue.capitalized }
}

struct GeneratorView: View {
    private let email: String // the account's, when no other address was entered
    let copy: (String) -> Void
    let use: ((String) -> Void)?
    @State private var options: GeneratorOptions
    @State private var value = ""
    @State private var problem: String?
    @Environment(\.dismiss) private var dismiss

    // initial: the tab a form asks for. use: fill that form; without it, Copy is the main action.
    init(initial: GeneratorOptions.Kind? = nil, email: String = "", copy: @escaping (String) -> Void, use: ((String) -> Void)? = nil) {
        var stored = GeneratorOptions.load()
        if let initial { stored.type = initial }
        _options = State(initialValue: stored)
        self.email = email
        self.copy = copy
        self.use = use
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    SwiftUI.Picker("Type", selection: $options.type) {
                        ForEach(GeneratorOptions.Kind.allCases) { Text($0.title).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                }
                output
                settings
            }
            .wardGrouped()
            .navigationTitle("Generator")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(use == nil ? "Done" : "Cancel") { dismiss() } }
                if let use {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Use") {
                            use(value)
                            dismiss()
                        }
                        .fontWeight(.semibold)
                        .disabled(value.isEmpty)
                    }
                }
            }
            .onAppear { regenerate() }
            .onChange(of: options) {
                options.save()
                regenerate()
            }
        }
    }

    private var output: some View {
        Section {
            VStack(alignment: .leading, spacing: 10) {
                if let problem {
                    Text(problem).font(.subheadline).foregroundStyle(WardPalette.muted)
                } else {
                    Text(coloredSecret(value))
                        .font(.title3.monospaced())
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .privacySensitive()
                }
                if options.type != .username { StrengthMeter(bits: WardGenerator.bits(options)) }
            }
            .padding(.vertical, 4)
            .wardRow()
            HStack {
                CopyButton("Copy") {
                    guard !value.isEmpty else { return false }
                    copy(value)
                    return true
                }
                Spacer()
                Button { regenerate() } label: { Label("Regenerate", systemImage: "arrow.clockwise") }
                    .buttonStyle(.borderless)
            }
            .wardRow()
        }
    }

    @ViewBuilder private var settings: some View {
        switch options.type {
        case .password:
            Section {
                stepper("Length", $options.length, GeneratorOptions.lengths)
                toggle("Uppercase (A–Z)", $options.upper)
                toggle("Lowercase (a–z)", $options.lower)
                toggle("Numbers (0–9)", $options.digits)
                toggle("Symbols (\(WardGenerator.sets.symbols))", $options.symbols)
                toggle("Avoid look-alike characters", $options.avoidAmbiguous)
            }
        case .passphrase:
            Section {
                stepper("Words", $options.words, GeneratorOptions.wordCounts)
                LabeledContent("Separator") {
                    TextField("-", text: $options.separator)
                        .multilineTextAlignment(.trailing)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                .wardRow()
                toggle("Capitalize", $options.capitalize)
                toggle("Include a number", $options.number)
            }
        case .username:
            Section {
                SwiftUI.Picker("Style", selection: $options.userType) {
                    Text("Random word").tag(GeneratorOptions.UserKind.word)
                    Text("Plus address").tag(GeneratorOptions.UserKind.plus)
                    Text("Catch-all").tag(GeneratorOptions.UserKind.catchall)
                }
                .wardRow()
                switch options.userType {
                case .word:
                    toggle("Capitalize", $options.capitalize)
                    toggle("Include a number", $options.userNumber)
                case .plus: address("Email", email.isEmpty ? "you@example.com" : email, $options.email)
                case .catchall: address("Domain", "example.com", $options.domain)
                }
            }
        }
    }

    private func regenerate() {
        var filled = options
        if filled.email.isEmpty { filled.email = email }
        do {
            value = try WardGenerator.generate(filled)
            problem = nil
        } catch {
            value = ""
            problem = (error as? GeneratorError)?.message
        }
    }
    private func toggle(_ title: String, _ value: Binding<Bool>) -> some View {
        Toggle(title, isOn: value).wardRow()
    }
    private func stepper(_ title: String, _ value: Binding<Int>, _ range: ClosedRange<Int>) -> some View {
        VStack(alignment: .leading) {
            Stepper("\(title): \(value.wrappedValue)", value: value, in: range)
            Slider(value: Binding(get: { Double(value.wrappedValue) }, set: { value.wrappedValue = Int($0.rounded()) }),
                   in: Double(range.lowerBound)...Double(range.upperBound), step: 1)
                .accessibilityLabel(title)
        }
        .wardRow()
    }
    private func address(_ title: String, _ prompt: String, _ value: Binding<String>) -> some View {
        LabeledContent(title) {
            TextField(prompt, text: value)
                .multilineTextAlignment(.trailing)
                .keyboardType(.emailAddress)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
        }
        .wardRow()
    }
}
#endif
