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
            .navigationTitle(composing ? "New Send" : "Send")
            .toolbar {
                ToolbarItem(placement:.cancellationAction) {
                    if composing || selected != nil {
                        Button(composing ? "Cancel" : "Back") {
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
                        Button("Create") { run(.create(draft)) }
                            .disabled(draft.name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty ||
                                      (draft.file == nil && !(1...100_000).contains(draft.text.utf8.count)))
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
                if let file = draft.file {
                    Text(file.name)
                    Button("Remove file") { draft.file = nil }
                } else {
                    TextField("Text",text:$draft.text,axis:.vertical).lineLimit(3...10)
                    Toggle("Hide text until revealed",isOn:$draft.hidden)
                    if draft.text.isEmpty { Button("Choose file (up to 10 MB)") { importing = true } }
                    if draft.text.utf8.count > 100_000 { Text("Shorten the text to 100 KB or less.") }
                }
            } footer: { Text("Recipients can see the name and content. This is a separate copy.") }
            Section("Access") {
                Stepper("Delete after \(draft.days) days",value:$draft.days,in:1...30)
                Stepper(draft.limit == 0 ? "Unlimited views" : "View limit: \(draft.limit)",value:$draft.limit,in:0...1000)
                Toggle("Hide my email",isOn:$draft.hideEmail)
                SecureField("Optional password",text:$draft.password)
            }
        }
        .autocorrectionDisabled()
        .fileImporter(isPresented:$importing,allowedContentTypes:[.data]) { result in
            guard case .success(let url) = result else { return }
            busy = true
            operation = Task {
                defer { busy = false }
                do {
                    let data = try await Self.read(url)
                    draft.file = (url.lastPathComponent,data)
                    if draft.name.isEmpty { draft.name = url.lastPathComponent }
                } catch { problem = "Choose a nonempty, readable file up to 10 MB." }
            }
        }
    }

    nonisolated private static func read(_ url: URL) async throws -> Data {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let handle = try FileHandle(forReadingFrom:url)
        defer { try? handle.close() }
        var data = Data()
        while let chunk = try handle.read(upToCount:65536), !chunk.isEmpty {
            try Task.checkCancellation()
            data.append(chunk)
            guard data.count <= SendDraft.fileLimit else { throw Failure.invalid }
        }
        guard !data.isEmpty else { throw Failure.invalid }
        return data
    }

    private func detail(_ item: WardSend) -> some View {
        Form {
            Section {
                Text(item.name).font(.headline)
                DisclosureGroup("Content") { Text(item.content) }
                Text("Deletes \(item.deletion) UTC · \(item.accesses) views")
            }
            if !item.disabled {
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
            } else { Text("Disabled") }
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
                case .create:
                    draft = SendDraft()
                    composing = false
                    selected = rows.first
                case .delete:
                    items.removeAll { $0.id == selected?.id }
                    selected = nil
                    copied = false
                }
            } catch {
                problem = "Check your connection and account restrictions. Refresh Sends before retrying a change."
            }
        }
    }
}
