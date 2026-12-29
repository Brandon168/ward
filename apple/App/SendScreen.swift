import SwiftUI
import UniformTypeIdentifiers

struct SendScreen: View {
    let session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var items = [WardSend]()
    @State private var draft: SendDraft
    @State private var composing: Bool
    @State private var selected: WardSend?
    @State private var importing = false
    @State private var busy = false
    @State private var copied = false
    @State private var removingPassword = false
    @State private var deleting = false
    @State private var problem: String?
    @State private var operation: Task<Void,Never>?

    init(session: Session, note: Object) {
        self.session = session
        _draft = State(initialValue:SendDraft(name:note.str("name"),text:note.str("text")))
        _composing = State(initialValue:!note.isEmpty)
    }

    var body: some View {
        NavigationStack {
            Group {
                if composing { editor }
                else if let item = selected { detail(item) }
                else {
                    List {
                        Button("New Send") { composing = true }
                        Button("Refresh") { run(.list) }
                        ForEach(items) { item in
                            Button { selected = item } label: {
                                VStack(alignment:.leading) {
                                    Text(item.name)
                                    Text(item.disabled ? "Disabled" : "Deletes \(item.deletion) UTC")
                                        .font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                        if items.isEmpty && !busy { Text("No Sends").foregroundStyle(.secondary) }
                    }
                }
            }
            .disabled(busy)
            .navigationTitle(composing ? (selected == nil ? "New Send" : "Edit Send") : "Send")
            .toolbar {
                ToolbarItem(placement:.cancellationAction) {
                    if composing || selected != nil {
                        Button(composing ? "Cancel" : "Back") {
                            if composing && selected != nil {
                                composing = false
                                draft = SendDraft()
                                return
                            }
                            selected = nil
                            copied = false
                            composing = false
                            draft = SendDraft()
                            run(.list)
                        }.disabled(busy)
                    } else { Button("Done") { dismiss() } }
                }
                ToolbarItem(placement:.confirmationAction) {
                    if busy { ProgressView() }
                    else if composing {
                        Button(selected == nil ? "Create" : "Save") {
                            if let item = selected { run(.update(item,draft)) }
                            else { run(.create(draft)) }
                        }
                            .disabled(draft.name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty ||
                                      (selected?.isFile != true && draft.file == nil && draft.text.isEmpty))
                    }
                }
            }
        }
        .interactiveDismissDisabled(busy)
        .task { if !composing { run(.list) } }
        .onDisappear { operation?.cancel() }
        .alert("Send", isPresented:Binding(get:{ problem != nil }, set:{ if !$0 { problem = nil } })) {
            Button("OK") {}
        } message: { Text(problem ?? "") }
    }

    private var editor: some View {
        Form {
            Section {
                TextField("Name",text:$draft.name)
                if let item = selected, item.isFile {
                    Text(item.content)
                } else if let file = draft.file {
                    Text(file.name)
                    Button("Remove file") { draft.file = nil }
                } else {
                    TextField("Text",text:$draft.text,axis:.vertical).lineLimit(3...10)
                    Toggle("Hide text until revealed",isOn:$draft.hidden)
                    if selected == nil && draft.text.isEmpty { Button("Choose file") { importing = true } }
                }
            } footer: { Text("Recipients can see the name and content. This is a separate copy.") }
            Section("Access") {
                if draft.deletionDate != nil {
                    DatePicker("Delete on",selection:date($draft.deletionDate),in:Date()...Date().addingTimeInterval(30*86400))
                } else {
                    Stepper("Delete after \(draft.days) days",value:$draft.days,in:1...30)
                }
                Toggle("Set expiration",isOn:Binding(get:{ draft.expirationDate != nil },set:{ enabled in
                    draft.expirationDate = enabled ? Date().addingTimeInterval(3600).ISO8601Format() : nil
                }))
                if draft.expirationDate != nil {
                    DatePicker("Expires",selection:date($draft.expirationDate))
                }
                Stepper(draft.limit == 0 ? "Unlimited views" : "View limit: \(draft.limit)",
                        value:$draft.limit,in:0...max(1000,draft.limit))
                Toggle("Hide my email",isOn:$draft.hideEmail)
                Toggle("Disable this Send",isOn:$draft.disabled)
            }
            Section {
                if selected?.protected == true { Text("Password required") }
                else { SecureField("Optional password",text:$draft.password) }
            } footer: {
                Text("Vaultwarden doesn’t support verification by recipient email. Share any password separately.")
            }
            Section("Private notes") {
                TextField("Only visible to you",text:$draft.notes,axis:.vertical)
            }
        }
        .autocorrectionDisabled()
        .fileImporter(isPresented:$importing,allowedContentTypes:[.data]) { result in
            guard case .success(let url) = result else { return }
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            if let size = try? url.resourceValues(forKeys:[.fileSizeKey]).fileSize, size == 0 {
                problem = "Choose a non-empty file."
                return
            }
            draft.file = SendFile(url:url)
            if draft.name.isEmpty { draft.name = url.lastPathComponent }
        }
    }

    private func date(_ field: Binding<String?>) -> Binding<Date> {
        Binding(get:{
            let value = field.wrappedValue ?? ""
            let iso = ISO8601DateFormatter()
            iso.formatOptions.insert(.withFractionalSeconds)
            return iso.date(from:value) ?? ISO8601DateFormatter().date(from:value) ?? Date()
        },set:{ field.wrappedValue = $0.ISO8601Format() })
    }

    private func detail(_ item: WardSend) -> some View {
        Form {
            Section {
                Text(item.name).font(.headline)
                DisclosureGroup("Content") { Text(item.content) }
                Text("Deletes \(item.deletion) UTC · \(item.accesses) views")
            }
            if item.editable {
                Button("Edit Send") {
                    copied = false
                    draft = item.editDraft
                    composing = true
                }
                if item.protected {
                    Button("Remove password",role:.destructive) { removingPassword = true }
                        .confirmationDialog("Remove the password? Anyone with the link could open this Send.",
                                            isPresented:$removingPassword,titleVisibility:.visible) {
                            Button("Remove password",role:.destructive) { run(.removePassword(item)) }
                        }
                }
            } else {
                Text("Ward can’t edit these access settings. Open the original client to manage this Send.")
            }
            if !item.disabled && item.editable {
                Section {
                    Button(copied ? "Copied for 30 seconds" : "Copy link") {
                        UIPasteboard.general.setItems([["public.utf8-plain-text":item.link]],
                            options:[.localOnly:true,.expirationDate:Date().addingTimeInterval(30)])
                        copied = true
                    }
                    ShareLink(item:item.link)
                } footer: {
                    Text(item.protected ? "Share the password separately." : "Anyone with this link can open it.")
                }
            } else if item.disabled { Text("Disabled") }
            Button("Delete Send",role:.destructive) { deleting = true }
                .confirmationDialog("Stop sharing and delete this Send?",isPresented:$deleting,titleVisibility:.visible) {
                    Button("Delete Send",role:.destructive) {
                        if let id = UUID(uuidString:item.id) { run(.delete(id)) }
                    }
                }
        }
    }

    private func run(_ action: SendAction) {
        busy = true
        operation = Task {
            defer { busy = false }
            do {
                let rows = try await session.perform(action)
                switch action {
                case .list: items = rows
                case .create, .update, .removePassword:
                    copied = false
                    draft = SendDraft()
                    composing = false
                    selected = rows.first
                case .delete:
                    items.removeAll { $0.id == selected?.id }
                    selected = nil
                    copied = false
                }
            } catch Failure.conflict {
                draft = SendDraft()
                composing = false
                selected = nil
                items = []
                problem = "This Send changed. Refresh Sends before editing again."
            } catch {
                problem = "Check your connection and account restrictions. Refresh Sends before retrying a change."
            }
        }
    }
}
