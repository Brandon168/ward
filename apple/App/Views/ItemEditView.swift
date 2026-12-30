#if os(iOS)
import SwiftUI

struct ItemEditView: View {
    @Bindable var model: VaultModel
    private let original: VaultItem
    @State private var draft: VaultItem
    @State private var showPassword = false
    @State private var generating: GeneratorOptions.Kind?
    @State private var scanning = false
    @State private var discarding = false
    @State private var trashing = false
    @State private var addingFolder = false
    @State private var folderName = ""
    @Environment(\.dismiss) private var dismiss

    init(model: VaultModel, item: VaultItem) {
        self.model = model
        original = item
        _draft = State(initialValue: item)
    }

    private var dirty: Bool { draft != original }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if draft.isNew {
                        SwiftUI.Picker("Type", selection: $draft.type) {
                            ForEach(ItemType.allCases, id: \.self) { Text($0.title).tag($0) }
                        }
                        .wardRow()
                    }
                    TextField("Name", text: $draft.name).wardRow()
                }
                typeSections
                customFields
                Section("Notes") {
                    TextField("Notes", text: $draft.notes, axis: .vertical).lineLimit(3...12).wardRow()
                }
                organise
                if !draft.isNew {
                    Section {
                        Button("Move to trash", role: .destructive) { trashing = true }
                            .frame(maxWidth: .infinity)
                            .wardRow()
                    }
                }
            }
            .wardGrouped()
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(draft.isNew ? "New \(draft.type.title.lowercased())" : "Edit")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { if dirty { discarding = true } else { dismiss() } }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if model.saving { ProgressView() }
                    else {
                        Button("Save") { Task { _ = await model.save(draft) } }
                            .fontWeight(.semibold)
                            .disabled(draft.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .disabled(model.saving)
        }
        // A link only means something within one type of item.
        .onChange(of: draft.type) { draft.fields.removeAll { $0.kind == .linked } }
        .interactiveDismissDisabled(dirty || model.saving)
        .confirmationDialog("Discard your changes?", isPresented: $discarding, titleVisibility: .visible) {
            Button("Discard changes", role: .destructive) { dismiss() }
            Button("Keep editing", role: .cancel) {}
        }
        .confirmationDialog("Move to trash?", isPresented: $trashing, titleVisibility: .visible) {
            Button("Move to trash", role: .destructive) {
                Task {
                    await model.trash(draft.id)
                    if model.problem == nil { dismiss() }
                }
            }
        }
        .alert("Ward", isPresented: Binding(get: { model.problem != nil }, set: { if !$0 { model.problem = nil } })) {
            Button("OK") {}
        } message: {
            Text(model.problem ?? "")
        }
        .alert("New folder", isPresented: $addingFolder) {
            TextField("Name", text: $folderName)
            Button("Create") {
                let name = folderName
                Task { if let id = await model.createFolder(name) { draft.folderId = id } }
            }
            Button("Cancel", role: .cancel) {}
        }
        .sheet(item: $generating) { kind in
            GeneratorView(initial: kind, email: model.account?.email ?? "", copy: { model.copy($0) }) { value in
                if kind == .username { draft.username = value }
                else {
                    draft.password = value
                    showPassword = true
                }
            }
        }
        .sheet(isPresented: $scanning) {
            QRScannerView { draft.totp = $0 }
        }
    }

    @ViewBuilder private var typeSections: some View {
        switch draft.type {
        case .login:
            Section("Login") {
                HStack {
                    plain("Username", $draft.username).textContentType(.username).keyboardType(.emailAddress)
                    icon("wand.and.stars", "Generate username") { generating = .username }
                }
                .wardRow()
                if draft.viewPassword {
                    HStack {
                        secure("Password", $draft.password, shown: showPassword)
                        RevealButton(shown: $showPassword, label: "password")
                        icon("wand.and.stars", "Generate password") { generating = .password }
                    }
                    .wardRow()
                    if !draft.password.isEmpty {
                        StrengthMeter(bits: PasswordStrength.estimatedBits(draft.password)).wardRow()
                    }
                }
                HStack {
                    plain("One-time code key or otpauth:// link", $draft.totp)
                    icon("qrcode.viewfinder", "Scan setup QR code") { scanning = true }
                }
                .wardRow()
            }
            Section("Websites") {
                ForEach($draft.uris) { $entry in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            plain("https://example.com", $entry.uri).keyboardType(.URL).textContentType(.URL)
                            icon("minus.circle", "Remove website", role: .destructive) {
                                draft.uris.removeAll { $0.id == entry.id }
                            }
                        }
                        SwiftUI.Picker("Match", selection: $entry.match) {
                            Text("Default (\(model.settings.defaultMatch.title))").tag(URIMatch?.none)
                            ForEach(URIMatch.allCases, id: \.self) { Text($0.title).tag(URIMatch?.some($0)) }
                        }
                        .font(.subheadline)
                        .foregroundStyle(WardPalette.muted)
                    }
                    .wardRow()
                }
                Button { draft.uris.append(ItemURI()) } label: { Label("Add website", systemImage: "plus") }.wardRow()
            }
        case .card: section("Card", SectionField.card, \.card)
        case .identity: section("Identity", SectionField.identity, \.identity)
        case .sshKey: section("SSH key", SectionField.sshKey, \.sshKey)
        case .note: EmptyView()
        }
    }

    private func section(_ title: String, _ layout: [SectionField], _ path: WritableKeyPath<VaultItem, [String: String]>) -> some View {
        Section(title) {
            ForEach(layout) { field in
                let value = Binding(get: { draft[keyPath: path][field.key] ?? "" },
                                    set: { draft[keyPath: path][field.key] = $0 })
                LabeledField(label: field.label) {
                    if field.key == "privateKey" {
                        TextField(field.label, text: value, axis: .vertical)
                            .lineLimit(3...8)
                            .font(.footnote.monospaced())
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .privacySensitive()
                    } else if field.secret {
                        SecretInput(label: field.label, text: value)
                    } else {
                        TextField(field.label, text: value)
                            .autocorrectionDisabled()
                    }
                }
                .wardRow()
            }
            // Never over a key that is already there.
            if path == \VaultItem.sshKey, (draft.sshKey["privateKey"] ?? "").isEmpty {
                Button { draft.sshKey = SSHKey.generate(comment: draft.name) } label: {
                    Label("Generate new key", systemImage: "wand.and.stars")
                }
                .wardRow()
            }
        }
        .onChange(of: draft.sshKey["privateKey"]) { _, text in
            // A pasted key brings its public key and fingerprint.
            if let fields = SSHKey.parse(text ?? "") {
                draft.sshKey["publicKey"] = fields["publicKey"]
                draft.sshKey["keyFingerprint"] = fields["keyFingerprint"]
            }
        }
    }

    private var customFields: some View {
        Section("Custom fields") {
            ForEach($draft.fields) { $field in
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        TextField("Field name", text: $field.name).font(.subheadline.weight(.medium))
                        SwiftUI.Picker("Kind", selection: Binding(get: { field.kind }, set: { draft.setFieldKind(field.id, $0) })) {
                            ForEach(CustomField.Kind.allCases.filter { $0 != .linked || !draft.type.linkTargets.isEmpty }, id: \.self) {
                                Text($0.title).tag($0)
                            }
                        }
                        .labelsHidden()
                        icon("minus.circle", "Remove field", role: .destructive) { draft.removeField(field.id) }
                    }
                    switch field.kind {
                    case .text: plain("Value", $field.value)
                    case .hidden:
                        if draft.viewPassword { SecretInput(label: "Value", text: $field.value) }
                        else { Text("••••••••").foregroundStyle(WardPalette.muted) }
                    case .boolean: Toggle("On", isOn: $field.isOn)
                    case .linked:
                        SwiftUI.Picker("Linked to", selection: $field.linkedId) {
                            ForEach(draft.type.linkTargets, id: \.id) { Text($0.name).tag(Int?.some($0.id)) }
                        }
                    }
                }
                .wardRow()
            }
            Menu {
                ForEach(CustomField.Kind.allCases.filter { $0 != .linked || !draft.type.linkTargets.isEmpty }, id: \.self) { kind in
                    Button(kind.title) { draft.addField(kind) }
                }
            } label: {
                Label("Add field", systemImage: "plus")
            }
            .wardRow()
        }
    }

    @ViewBuilder private var organise: some View {
        Section {
            SwiftUI.Picker("Folder", selection: $draft.folderId) {
                Text("No folder").tag(String?.none)
                ForEach(model.folders) { Text($0.name).tag(String?.some($0.id)) }
            }
            .wardRow()
            Button {
                folderName = ""
                addingFolder = true
            } label: { Label("New folder", systemImage: "folder.badge.plus") }
                .wardRow()
            Toggle("Favorite", isOn: $draft.favorite).wardRow()
            Toggle("Ask for master password", isOn: $draft.reprompt).wardRow()
        }
        if let organization = draft.organizationId {
            Section("Collections") {
                ForEach(model.collections.filter { $0.organizationId == organization }) { collection in
                    Toggle(collection.name, isOn: Binding(
                        get: { draft.collectionIds.contains(collection.id) },
                        set: { on in
                            draft.collectionIds.removeAll { $0 == collection.id }
                            if on { draft.collectionIds.append(collection.id) }
                        }))
                    .wardRow()
                }
            }
        }
    }

    private func plain(_ prompt: String, _ text: Binding<String>) -> some View {
        TextField(prompt, text: text)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
    }
    @ViewBuilder private func secure(_ prompt: String, _ text: Binding<String>, shown: Bool) -> some View {
        Group {
            if shown { plain(prompt, text) } else { SecureField(prompt, text: text) }
        }
        .font(.body.monospaced())
        .textContentType(.password)
        .privacySensitive()
    }
    private func icon(_ symbol: String, _ label: String, role: ButtonRole? = nil, action: @escaping () -> Void) -> some View {
        Button(role: role, action: action) {
            Image(systemName: symbol).frame(width: 36, height: 36).contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(label)
    }
}

private struct LabeledField<Content: View>: View {
    let label: String
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.caption).foregroundStyle(WardPalette.muted).accessibilityHidden(true)
            content
        }
    }
}

private struct SecretInput: View {
    let label: String
    @Binding var text: String
    @State private var shown = false
    var body: some View {
        HStack {
            Group {
                if shown { TextField(label, text: $text).textInputAutocapitalization(.never).autocorrectionDisabled() }
                else { SecureField(label, text: $text) }
            }
            .font(.body.monospaced())
            .privacySensitive()
            RevealButton(shown: $shown, label: label.lowercased())
        }
    }
}
#endif
