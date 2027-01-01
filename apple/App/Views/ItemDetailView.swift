#if os(iOS)
import SwiftUI

struct ItemDetailView: View {
    @Bindable var model: VaultModel
    let id: String
    @Environment(\.duoLayout) private var layout
    @State private var shown: Set<String> = []
    @State private var trashing = false
    @State private var deleting = false
    @State private var removing: PasskeyInfo?
    @State private var showHistory = false
    @State private var attaching = false
    @State private var detaching: AttachmentInfo?

    // The list entry draws the head at once; secrets arrive with the full item.
    private var full: VaultItem? { model.detail?.id == id ? model.detail : nil }

    // In two columns the clock (open portrait) or the side rail owns the trailing corner.
    private var actionsInHead: Bool { layout.usesSplit && (layout.usesBand || layout.usesRail) }

    var body: some View {
        List {
            if let item = full ?? model.item(id) {
                head(item)
                if let full {
                    sections(full)
                    actions(full)
                } else {
                    ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
                }
            }
        }
        .listStyle(.insetGrouped)
        .wardGrouped()
        .wardBandTopMargin(layout.usesSplit && layout.usesBand)
        .navigationTitle(model.item(id)?.name ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(layout.usesSplit && layout.usesBand ? .hidden : .automatic, for: .navigationBar)
        .toolbar {
            if let item = full, !item.isTrashed, !actionsInHead {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if item.edit {
                        favoriteButton(item)
                        Button("Edit") { Task { await model.edit(item.id) } }
                    }
                }
            }
        }
        .task(id: id) { if full == nil { await model.open(id) } }
        .fileImporter(isPresented: $attaching, allowedContentTypes: [.data]) { result in
            if case .success(let url) = result { Task { await model.addAttachment(id, file: url) } }
        }
        .confirmationDialog("Delete this attachment?", isPresented: Binding(get: { detaching != nil }, set: { if !$0 { detaching = nil } }),
                            titleVisibility: .visible, presenting: detaching) { file in
            Button("Delete attachment", role: .destructive) { Task { await model.deleteAttachment(id, file.id) } }
        } message: { file in
            Text("\(file.fileName) is removed from the server. This can't be undone.")
        }
        .refreshable { await model.refresh() }
        .confirmationDialog("Move to trash?", isPresented: $trashing, titleVisibility: .visible) {
            Button("Move to trash", role: .destructive) { Task { await model.trash(id) } }
        } message: {
            Text("You can restore it from Trash for 30 days.")
        }
        .confirmationDialog("Delete permanently?", isPresented: $deleting, titleVisibility: .visible) {
            Button("Delete permanently", role: .destructive) { Task { await model.deletePermanently(id) } }
        } message: {
            Text("This can't be undone.")
        }
        .confirmationDialog("Delete this passkey?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                            titleVisibility: .visible, presenting: removing) { passkey in
            Button("Delete passkey", role: .destructive) {
                Task { await model.deletePasskey(id, credential: passkey.id) }
            }
        } message: { passkey in
            Text("You won't be able to sign in to \(passkey.rpId) with it. This can't be undone.")
        }
    }

    private func favoriteButton(_ item: VaultItem) -> some View {
        Button { Task { await model.toggleFavorite(item.id) } } label: {
            Image(systemName: item.favorite ? "star.fill" : "star")
                .foregroundStyle(item.favorite ? .orange : WardPalette.accent)
        }
        .accessibilityLabel(item.favorite ? "Remove from favorites" : "Add to favorites")
    }

    private func head(_ item: VaultItem) -> some View {
        Section {
            HStack(spacing: 12) {
                WardAvatar(name: item.name, type: item.type, big: true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.name).font(.title3.weight(.semibold)).foregroundStyle(WardPalette.fg).textSelection(.enabled)
                    Text([item.type.title, item.folderId.map { model.folderName($0) }, item.isArchived ? "Archived" : nil,
                          item.isTrashed ? "In Trash" : nil].compactMap { $0 }.joined(separator: " · "))
                        .font(.caption).foregroundStyle(WardPalette.muted)
                }
                Spacer(minLength: 0)
                // No room for them in a toolbar here: Edit and the star sit in the head.
                if actionsInHead && item.edit && !item.isTrashed {
                    favoriteButton(item).buttonStyle(.borderless)
                    Button("Edit") { Task { await model.edit(item.id) } }.buttonStyle(.borderedProminent)
                }
            }
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(top: 4, leading: 4, bottom: 4, trailing: 4))
        }
    }

    @ViewBuilder private func sections(_ item: VaultItem) -> some View {
        switch item.type {
        case .login: login(item)
        case .card: values("Card", SectionField.card, item.card, item)
        case .identity: values("Identity", SectionField.identity, item.identity, item)
        case .sshKey: values("SSH key", SectionField.sshKey, item.sshKey, item)
        case .note: EmptyView()
        }
        if !item.fields.isEmpty {
            Section("Custom fields") { ForEach(item.fields) { custom($0, item) } }
        }
        if !item.notes.isEmpty {
            Section("Notes") {
                HStack(alignment: .top) {
                    Text(item.notes).textSelection(.enabled).privacySensitive().frame(maxWidth: .infinity, alignment: .leading)
                    CopyButton("Copy notes") { await model.copy(.notes, of: item.id) }
                }
                .wardRow()
                // Send takes a copy of a secure note, as in the extension.
                if item.type == .note && !item.isTrashed {
                    Button { Task { await model.openSend(noteID: item.id) } } label: {
                        Label("Share via Send", systemImage: "paperplane")
                    }
                    .wardRow()
                }
            }
        }
        if !item.attachments.isEmpty || item.edit && !item.isTrashed {
            Section("Attachments") {
                ForEach(item.attachments) { file in
                    Button { Task { await model.openAttachment(item.id, file.id) } } label: {
                        LabeledContent {
                            Text(file.sizeName).foregroundStyle(WardPalette.muted)
                        } label: {
                            Label(file.fileName, systemImage: "paperclip").foregroundStyle(WardPalette.fg)
                        }
                    }
                    .swipeActions {
                        if item.edit { Button("Delete") { detaching = file }.tint(WardPalette.err) }
                    }
                    .contextMenu {
                        if item.edit { Button("Delete attachment", role: .destructive) { detaching = file } }
                    }
                    .wardRow()
                }
                if item.edit && !item.isTrashed {
                    Button { attaching = true } label: { Label("Add attachment", systemImage: "plus") }.wardRow()
                }
            }
        }
        if !item.history.isEmpty && item.viewPassword {
            Section {
                DisclosureGroup("Password history (\(item.history.count))", isExpanded: $showHistory) {
                    ForEach(Array(item.history.enumerated()), id: \.offset) { index, entry in
                        SecretRow(caption: date(entry.date) ?? "Earlier password", value: entry.password,
                                  shown: reveal("history-\(index)"), copy: { model.copy(entry.password); return true })
                    }
                }
                .wardRow()
            }
        }
    }

    @ViewBuilder private func login(_ item: VaultItem) -> some View {
        Section {
            if !item.username.isEmpty {
                ValueRow(caption: "Username", value: item.username) {
                    CopyButton("Copy username") { await model.copy(.username, of: item.id) }
                }
            }
            if !item.password.isEmpty && item.viewPassword {
                SecretRow(caption: "Password", value: item.password, shown: reveal("password"),
                          copy: { await model.copy(.password, of: item.id) })
            }
            if !item.totp.isEmpty {
                TimelineView(.periodic(from: .now, by: 1)) { timeline in
                    if let code = OneTimeCode(secret: item.totp, at: timeline.date) {
                        ValueRow(caption: "One-time code", value: code.spaced, mono: true) {
                            TOTPRing(secret: item.totp)
                            CopyButton("Copy one-time code") { await model.copy(.totp, of: item.id) }
                        }
                    } else {
                        ValueRow(caption: "One-time code", value: "This setup key can't be read") {}
                    }
                }
            }
        }
        if !item.uris.isEmpty {
            Section("Websites") {
                ForEach(item.uris) { entry in
                    ValueRow(caption: entry.match?.title ?? "Website", value: entry.uri) {
                        if let url = entry.url {
                            Link(destination: url) { Image(systemName: "safari").frame(width: 36, height: 36) }
                                .buttonStyle(.borderless)
                                .accessibilityLabel("Open website")
                        }
                        CopyButton("Copy address") { model.copy(entry.uri); return true }
                    }
                }
            }
        }
        if !item.passkeys.isEmpty {
            Section("Passkeys") {
                ForEach(item.passkeys) { passkey in
                    ValueRow(caption: "Passkey · \(passkey.rpId)",
                             value: date(passkey.created).map { "Created \($0)" } ?? passkey.userName) {
                        if item.edit && !item.isTrashed {
                            Button(role: .destructive) { removing = passkey } label: {
                                Image(systemName: "trash").frame(width: 36, height: 36)
                            }
                            .buttonStyle(.borderless)
                            .accessibilityLabel("Delete passkey")
                        } else {
                            Image(systemName: "person.badge.key").foregroundStyle(WardPalette.muted)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder private func values(_ title: String, _ layout: [SectionField], _ data: [String: String], _ item: VaultItem) -> some View {
        let present = layout.filter { !(data[$0.key] ?? "").isEmpty }
        if !present.isEmpty {
            Section(title) {
                ForEach(present) { field in
                    let value = data[field.key] ?? ""
                    if field.secret {
                        SecretRow(caption: field.label, value: value, shown: reveal(field.key),
                                  copy: { model.copy(value); return true })
                    } else {
                        ValueRow(caption: field.label, value: value, mono: field.key.hasSuffix("Key")) {
                            CopyButton("Copy \(field.label.lowercased())") { model.copy(value); return true }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder private func custom(_ field: CustomField, _ item: VaultItem) -> some View {
        let name = field.name.isEmpty ? field.kind.title : field.name
        switch field.kind {
        case .text:
            ValueRow(caption: name, value: field.value) {
                CopyButton("Copy \(name)") { model.copy(field.value); return true }
            }
        case .hidden:
            if item.viewPassword {
                SecretRow(caption: name, value: field.value, shown: reveal(field.id.uuidString),
                          copy: { model.copy(field.value); return true })
            } else {
                ValueRow(caption: name, value: "••••••••") {}
            }
        case .boolean:
            LabeledContent(name) {
                Image(systemName: field.isOn ? "checkmark.square.fill" : "square")
                    .foregroundStyle(field.isOn ? WardPalette.accent : WardPalette.muted)
                    .accessibilityLabel(field.isOn ? "On" : "Off")
            }
            .wardRow()
        case .linked:
            let target = item.type.linkTargets.first { $0.id == field.linkedId }?.name ?? "another field"
            ValueRow(caption: name, value: "Linked to \(target)") {}
        }
    }

    @ViewBuilder private func actions(_ item: VaultItem) -> some View {
        Section {
            if item.isTrashed {
                if item.edit {
                    Button { Task { await model.restore(item.id) } } label: { Label("Restore", systemImage: "arrow.uturn.backward") }
                        .wardRow()
                    Button(role: .destructive) { deleting = true } label: { Label("Delete permanently", systemImage: "trash.slash") }
                        .wardRow()
                }
            } else {
                Button { Task { await model.clone(item.id) } } label: { Label("Clone", systemImage: "plus.square.on.square") }
                    .wardRow()
                if item.edit {
                    Button { Task { await model.setArchived(item.id, !item.isArchived) } } label: {
                        Label(item.isArchived ? "Unarchive" : "Archive", systemImage: item.isArchived ? "tray.and.arrow.up" : "archivebox")
                    }
                    .wardRow()
                    Button(role: .destructive) { trashing = true } label: { Label("Move to trash", systemImage: "trash") }
                        .wardRow()
                }
            }
        } footer: {
            if let edited = date(item.revision) { Text("Last edited \(edited)") }
        }
    }

    private func reveal(_ key: String) -> Binding<Bool> {
        Binding(get: { shown.contains(key) }, set: { if $0 { shown.insert(key) } else { shown.remove(key) } })
    }
    // Server dates carry fractional seconds, which the plain ISO 8601 style rejects.
    private func date(_ value: String?) -> String? {
        guard let value else { return nil }
        let parsed = (try? Date(value, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
            ?? (try? Date(value, strategy: .iso8601))
        return parsed?.formatted(date: .abbreviated, time: .omitted)
    }
}

// A caption over its value in full, with its actions to the right.
struct ValueRow<Actions: View>: View {
    let caption: String
    let value: String
    var mono = false
    @ViewBuilder var actions: Actions

    var body: some View {
        HStack(spacing: 4) {
            VStack(alignment: .leading, spacing: 2) {
                Text(caption).font(.caption).foregroundStyle(WardPalette.muted)
                Text(value)
                    .font(mono ? .body.monospaced() : .body)
                    .foregroundStyle(WardPalette.fg)
                    .textSelection(.enabled)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            actions
        }
        .wardRow()
    }
}

struct SecretRow: View {
    let caption: String
    let value: String
    @Binding var shown: Bool
    let copy: () async -> Bool

    var body: some View {
        HStack(spacing: 4) {
            VStack(alignment: .leading, spacing: 2) {
                Text(caption).font(.caption).foregroundStyle(WardPalette.muted)
                if shown {
                    Text(coloredSecret(value)).font(.body.monospaced()).textSelection(.enabled)
                        .transition(.opacity)
                } else {
                    Text("••••••••••").font(.body.monospaced()).foregroundStyle(WardPalette.fg)
                        .accessibilityLabel("Hidden")
                        .transition(.opacity)
                }
            }
            .privacySensitive()
            .frame(maxWidth: .infinity, alignment: .leading)
            RevealButton(shown: $shown, label: caption.lowercased())
            CopyButton("Copy \(caption.lowercased())", action: copy)
        }
        .wardRow()
    }
}
#endif
