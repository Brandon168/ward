import SwiftUI
import UniformTypeIdentifiers

private enum WardColor {
    static let bg = Color(uiColor: Gate.bg)
    static let panel = Color(uiColor: Gate.panel)
    static let raised = Color(uiColor: Gate.raised)
    static let fg = Color(uiColor: Gate.fg)
    static let muted = Color(uiColor: Gate.muted)
    static let line = Color(uiColor: Gate.line)
    static let accent = Color(uiColor: Gate.accent)
    static let ok = Color(uiColor: Gate.ok)
    static let err = Color(uiColor: Gate.err)
}

private struct WardButtonStyle: ButtonStyle {
    enum Kind { case primary, secondary, danger, confirmed }
    let kind: Kind
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size:15,weight:.semibold))
            .frame(maxWidth:.infinity,minHeight:44)
            .padding(.horizontal,14)
            .background(background(pressed:configuration.isPressed))
            .foregroundStyle(foreground)
            .clipShape(RoundedRectangle(cornerRadius:8,style:.continuous))
            .overlay(
                RoundedRectangle(cornerRadius:8,style:.continuous)
                    .stroke(borderColor,lineWidth:kind == .primary || kind == .confirmed ? 0 : 1)
            )
            .opacity(enabled ? (configuration.isPressed ? 0.88 : 1) : 0.45)
    }

    private func background(pressed: Bool) -> Color {
        switch kind {
        case .primary: return WardColor.accent
        case .confirmed: return WardColor.ok
        case .secondary: return pressed ? WardColor.line : WardColor.raised
        case .danger: return pressed ? WardColor.err.opacity(0.16) : WardColor.panel
        }
    }
    private var foreground: Color {
        switch kind {
        case .primary, .confirmed: return .white
        case .secondary: return WardColor.fg
        case .danger: return WardColor.err
        }
    }
    private var borderColor: Color {
        switch kind {
        case .primary, .confirmed: return .clear
        case .secondary: return WardColor.line
        case .danger: return WardColor.err.opacity(0.45)
        }
    }
}

struct SendScreen: View {
    let session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var items = [WardSend]()
    @State private var draft: SendDraft
    @State private var composing: Bool
    @State private var selected: WardSend?
    @State private var importing = false
    @State private var busy = false
    @State private var loaded = false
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
            ZStack {
                WardColor.bg.ignoresSafeArea()
                if composing { editor }
                else if let item = selected { detail(item) }
                else { listView }
            }
            .disabled(busy)
            .navigationTitle(composing ? (selected == nil ? "New Send" : "Edit Send") : "Send")
            .toolbarBackground(WardColor.bg,for:.navigationBar)
            .toolbarBackground(.visible,for:.navigationBar)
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
                    if busy { ProgressView().tint(WardColor.accent) }
                    else if composing {
                        Button(selected == nil ? "Create" : "Save") {
                            if let item = selected { run(.update(item,draft)) }
                            else { run(.create(draft)) }
                        }
                            .fontWeight(.semibold)
                            .disabled(draft.name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty ||
                                      (selected?.isFile != true && draft.file == nil && draft.text.isEmpty))
                    } else if selected == nil && !items.isEmpty {
                        Button { composing = true } label: {
                            Image(systemName:"plus")
                        }.accessibilityLabel("New Send")
                    }
                }
            }
        }
        .background(WardColor.bg.ignoresSafeArea())
        .tint(WardColor.accent)
        .interactiveDismissDisabled(busy)
        .task { if !composing { run(.list) } }
        .onDisappear { operation?.cancel() }
        .alert("Send", isPresented:Binding(get:{ problem != nil }, set:{ if !$0 { problem = nil } })) {
            Button("OK") {}
        } message: { Text(problem ?? "") }
    }

    @ViewBuilder private var listView: some View {
        if items.isEmpty && !loaded && busy {
            ProgressView()
                .tint(WardColor.accent)
                .frame(maxWidth:.infinity,maxHeight:.infinity)
        } else if items.isEmpty {
            emptyState
        } else {
            List {
                Section {
                    HStack(spacing:10) {
                        Button { composing = true } label: {
                            Label("New Send",systemImage:"plus")
                        }.buttonStyle(WardButtonStyle(kind:.primary))
                        Button("Refresh") { run(.list) }
                            .buttonStyle(WardButtonStyle(kind:.secondary))
                    }
                    .listRowInsets(EdgeInsets(top:6,leading:0,bottom:6,trailing:0))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                }
                Section {
                    ForEach(items) { item in
                        Button { selected = item } label: {
                            HStack(spacing:12) {
                                Image(systemName:item.isFile ? "doc.fill" : "text.alignleft")
                                    .font(.system(size:14,weight:.semibold))
                                    .foregroundStyle(item.disabled ? WardColor.muted : WardColor.accent)
                                    .frame(width:32,height:32)
                                    .background(WardColor.raised)
                                    .clipShape(RoundedRectangle(cornerRadius:8,style:.continuous))
                                VStack(alignment:.leading,spacing:2) {
                                    HStack(spacing:5) {
                                        Text(item.name)
                                            .font(.system(size:15,weight:.semibold))
                                            .foregroundStyle(WardColor.fg)
                                            .lineLimit(1)
                                        if item.protected {
                                            Image(systemName:"lock.fill")
                                                .font(.system(size:11))
                                                .foregroundStyle(WardColor.muted)
                                        }
                                    }
                                    Text(item.disabled ? "Disabled" : "Deletes \(item.deletion) UTC")
                                        .font(.system(size:13))
                                        .foregroundStyle(item.disabled ? WardColor.err : WardColor.muted)
                                        .lineLimit(1)
                                }
                                Spacer(minLength:4)
                                Image(systemName:"chevron.right")
                                    .font(.system(size:12,weight:.semibold))
                                    .foregroundStyle(WardColor.muted.opacity(0.6))
                            }
                            .padding(.vertical,4)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .listRowBackground(WardColor.panel)
                        .listRowSeparatorTint(WardColor.line)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(WardColor.bg.ignoresSafeArea())
        }
    }

    private var emptyState: some View {
        GeometryReader { proxy in
            let maxCardWidth: CGFloat = proxy.size.width >= 560 ? 380 : 320
            VStack(spacing:14) {
                Image(systemName:"paperplane.fill")
                    .font(.system(size:22,weight:.semibold))
                    .foregroundStyle(WardColor.accent)
                    .frame(width:52,height:52)
                    .background(WardColor.panel)
                    .clipShape(RoundedRectangle(cornerRadius:14,style:.continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius:14,style:.continuous)
                            .stroke(WardColor.line,lineWidth:1)
                    )
                Text("No Sends yet")
                    .font(.system(size:18,weight:.semibold))
                    .foregroundStyle(WardColor.fg)
                Text("Share encrypted text or files with a link that expires automatically.")
                    .font(.system(size:14))
                    .foregroundStyle(WardColor.muted)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal,8)
                VStack(spacing:10) {
                    Button { composing = true } label: {
                        Label("New Send",systemImage:"plus")
                    }.buttonStyle(WardButtonStyle(kind:.primary))
                    Button("Refresh") { run(.list) }
                        .buttonStyle(WardButtonStyle(kind:.secondary))
                }
                .padding(.top,6)
            }
            .frame(maxWidth:maxCardWidth)
            .padding(24)
            .frame(maxWidth:.infinity,maxHeight:.infinity)
            .background(WardColor.bg.ignoresSafeArea())
        }
    }

    private var editor: some View {
        Form {
            Section {
                TextField("Name",text:$draft.name)
                    .foregroundStyle(WardColor.fg)
                if let item = selected, item.isFile {
                    Text(item.content).foregroundStyle(WardColor.fg)
                } else if let file = draft.file {
                    HStack {
                        Label(file.name,systemImage:"doc.fill")
                            .foregroundStyle(WardColor.fg)
                            .lineLimit(1)
                        Spacer()
                        Button("Remove") { draft.file = nil }
                            .foregroundStyle(WardColor.err)
                    }
                } else {
                    TextField("Text",text:$draft.text,axis:.vertical)
                        .lineLimit(3...10)
                        .foregroundStyle(WardColor.fg)
                    Toggle("Hide text until revealed",isOn:$draft.hidden)
                        .foregroundStyle(WardColor.fg)
                    if selected == nil && draft.text.isEmpty {
                        Button("Choose file") { importing = true }
                            .buttonStyle(WardButtonStyle(kind:.secondary))
                            .listRowInsets(EdgeInsets(top:8,leading:12,bottom:8,trailing:12))
                    }
                }
            } footer: {
                Text("Recipients can see the name and content. This is a separate copy.")
                    .foregroundStyle(WardColor.muted)
            }
            .listRowBackground(WardColor.panel)
            .listRowSeparatorTint(WardColor.line)

            Section {
                if draft.deletionDate != nil {
                    DatePicker("Delete on",selection:date($draft.deletionDate),in:Date()...Date().addingTimeInterval(30*86400))
                        .foregroundStyle(WardColor.fg)
                } else {
                    Stepper("Delete after \(draft.days) days",value:$draft.days,in:1...30)
                        .foregroundStyle(WardColor.fg)
                }
                Toggle("Set expiration",isOn:Binding(get:{ draft.expirationDate != nil },set:{ enabled in
                    draft.expirationDate = enabled ? Date().addingTimeInterval(3600).ISO8601Format() : nil
                }))
                    .foregroundStyle(WardColor.fg)
                if draft.expirationDate != nil {
                    DatePicker("Expires",selection:date($draft.expirationDate))
                        .foregroundStyle(WardColor.fg)
                }
                Stepper(draft.limit == 0 ? "Unlimited views" : "View limit: \(draft.limit)",
                        value:$draft.limit,in:0...max(1000,draft.limit))
                    .foregroundStyle(WardColor.fg)
                Toggle("Hide my email",isOn:$draft.hideEmail)
                    .foregroundStyle(WardColor.fg)
                Toggle("Disable this Send",isOn:$draft.disabled)
                    .foregroundStyle(WardColor.fg)
            } header: {
                Text("Access").foregroundStyle(WardColor.muted)
            }
            .listRowBackground(WardColor.panel)
            .listRowSeparatorTint(WardColor.line)

            Section {
                if selected?.protected == true {
                    Label("Password required",systemImage:"lock.fill")
                        .foregroundStyle(WardColor.muted)
                } else {
                    SecureField("Optional password",text:$draft.password)
                        .foregroundStyle(WardColor.fg)
                }
            } footer: {
                Text("Vaultwarden doesn’t support verification by recipient email. Share any password separately.")
                    .foregroundStyle(WardColor.muted)
            }
            .listRowBackground(WardColor.panel)
            .listRowSeparatorTint(WardColor.line)

            Section {
                TextField("Only visible to you",text:$draft.notes,axis:.vertical)
                    .foregroundStyle(WardColor.fg)
            } header: {
                Text("Private notes").foregroundStyle(WardColor.muted)
            }
            .listRowBackground(WardColor.panel)
            .listRowSeparatorTint(WardColor.line)
        }
        .scrollContentBackground(.hidden)
        .background(WardColor.bg.ignoresSafeArea())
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
                VStack(alignment:.leading,spacing:6) {
                    Text(item.name)
                        .font(.system(size:17,weight:.semibold))
                        .foregroundStyle(WardColor.fg)
                    Text("Deletes \(item.deletion) UTC · \(item.accesses) views")
                        .font(.system(size:13))
                        .foregroundStyle(WardColor.muted)
                }
                .padding(.vertical,2)
                DisclosureGroup("Content") {
                    Text(item.content)
                        .foregroundStyle(WardColor.fg)
                        .textSelection(.enabled)
                        .privacySensitive()
                }
                .foregroundStyle(WardColor.fg)
            }
            .listRowBackground(WardColor.panel)
            .listRowSeparatorTint(WardColor.line)

            if !item.disabled && item.editable {
                Section {
                    VStack(spacing:10) {
                        Button {
                            UIPasteboard.general.setItems([["public.utf8-plain-text":item.link]],
                                options:[.localOnly:true,.expirationDate:Date().addingTimeInterval(30)])
                            Haptic.light()
                            copied = true
                        } label: {
                            Label(copied ? "Copied for 30 seconds" : "Copy link",
                                  systemImage:copied ? "checkmark" : "doc.on.doc")
                        }.buttonStyle(WardButtonStyle(kind:copied ? .confirmed : .primary))
                        ShareLink(item:item.link) {
                            Label("Share link",systemImage:"square.and.arrow.up")
                        }.buttonStyle(WardButtonStyle(kind:.secondary))
                    }
                    .listRowInsets(EdgeInsets(top:6,leading:0,bottom:6,trailing:0))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                } footer: {
                    Text(item.protected ? "Share the password separately." : "Anyone with this link can open it.")
                        .foregroundStyle(WardColor.muted)
                }
            } else if item.disabled {
                Section {
                    Label("Disabled",systemImage:"pause.circle.fill")
                        .foregroundStyle(WardColor.err)
                }
                .listRowBackground(WardColor.panel)
                .listRowSeparatorTint(WardColor.line)
            }

            Section {
                VStack(spacing:10) {
                    if item.editable {
                        Button("Edit Send") {
                            copied = false
                            draft = item.editDraft
                            composing = true
                        }.buttonStyle(WardButtonStyle(kind:.secondary))
                        if item.protected {
                            Button("Remove password") { removingPassword = true }
                                .buttonStyle(WardButtonStyle(kind:.danger))
                                .confirmationDialog("Remove the password? Anyone with the link could open this Send.",
                                                    isPresented:$removingPassword,titleVisibility:.visible) {
                                    Button("Remove password",role:.destructive) { run(.removePassword(item)) }
                                }
                        }
                    } else {
                        Text("Ward can’t edit these access settings. Open the original client to manage this Send.")
                            .font(.system(size:13))
                            .foregroundStyle(WardColor.muted)
                            .frame(maxWidth:.infinity,alignment:.leading)
                            .padding(12)
                            .background(WardColor.panel)
                            .clipShape(RoundedRectangle(cornerRadius:8,style:.continuous))
                    }
                    Button("Delete Send") { deleting = true }
                        .buttonStyle(WardButtonStyle(kind:.danger))
                        .confirmationDialog("Stop sharing and delete this Send?",isPresented:$deleting,titleVisibility:.visible) {
                            Button("Delete Send",role:.destructive) {
                                if let id = UUID(uuidString:item.id) { run(.delete(id)) }
                            }
                        }
                }
                .listRowInsets(EdgeInsets(top:6,leading:0,bottom:6,trailing:0))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }
        }
        .scrollContentBackground(.hidden)
        .background(WardColor.bg.ignoresSafeArea())
    }

    private func run(_ action: SendAction) {
        busy = true
        operation = Task {
            defer { busy = false }
            do {
                let rows = try await session.perform(action)
                switch action {
                case .list:
                    items = rows
                    loaded = true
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
                loaded = true
                problem = "This Send changed. Refresh Sends before editing again."
            } catch {
                loaded = true
                problem = "Check your connection and account restrictions. Refresh Sends before retrying a change."
            }
        }
    }
}
