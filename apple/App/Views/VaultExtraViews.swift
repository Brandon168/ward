#if os(iOS)
import SwiftUI
import QuickLook
import UniformTypeIdentifiers

// Changes made offline. Those that clash with the server wait here for a decision.
struct PendingChangesView: View {
    @Bindable var model: VaultModel

    var body: some View {
        List {
            ForEach(model.pending) { change in
                Section {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(change.title).foregroundStyle(WardPalette.fg)
                        Text(change.explanation).font(.caption)
                            .foregroundStyle(change.problem.isEmpty ? WardPalette.muted : WardPalette.err)
                    }
                    .wardRow()
                    if change.problem == "changed" {
                        Button("Keep mine") { Task { await model.resolve(change.id, keepMine: true) } }.wardRow()
                    }
                    if !change.problem.isEmpty {
                        Button("Discard my change", role: .destructive) {
                            Task { await model.resolve(change.id, keepMine: false) }
                        }
                        .wardRow()
                    }
                }
            }
        }
        .wardGrouped()
        .overlay {
            if model.pending.isEmpty {
                ContentUnavailableView("Everything is saved", systemImage: "checkmark.circle")
            }
        }
        .navigationTitle("Waiting changes")
        .refreshable { await model.refresh() }
    }
}

struct FoldersView: View {
    @Bindable var model: VaultModel
    @State private var name = ""
    @State private var renaming: WardFolder?
    @State private var adding = false
    @State private var deleting: WardFolder?

    var body: some View {
        List {
            ForEach(model.folders) { folder in
                Button {
                    name = folder.name
                    renaming = folder
                } label: {
                    Label(folder.name, systemImage: "folder").foregroundStyle(WardPalette.fg)
                }
                .swipeActions { Button("Delete") { deleting = folder }.tint(WardPalette.err) }
                .contextMenu { Button("Delete", role: .destructive) { deleting = folder } }
                .wardRow()
            }
        }
        .wardGrouped()
        .overlay {
            if model.folders.isEmpty { ContentUnavailableView("No folders", systemImage: "folder") }
        }
        .navigationTitle("Folders")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    name = ""
                    adding = true
                } label: { Label("New folder", systemImage: "folder.badge.plus") }
            }
        }
        .alert("New folder", isPresented: $adding) {
            TextField("Name", text: $name)
            Button("Create") {
                let value = name
                Task {
                    _ = await model.createFolder(value)
                    await model.refresh()
                }
            }
            Button("Cancel", role: .cancel) {}
        }
        .alert("Rename folder", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }),
               presenting: renaming) { folder in
            TextField("Name", text: $name)
            Button("Save") {
                let value = name
                Task { await model.renameFolder(folder.id, value) }
            }
            Button("Cancel", role: .cancel) {}
        }
        .confirmationDialog("Delete this folder?", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                            titleVisibility: .visible, presenting: deleting) { folder in
            Button("Delete folder", role: .destructive) { Task { await model.deleteFolder(folder.id) } }
        } message: { folder in
            Text("Items in \(folder.name) stay in your vault without a folder.")
        }
    }
}

private struct ExportDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.json, .commaSeparatedText] }
    var data: Data
    init(_ data: Data) { self.data = data }
    init(configuration: ReadConfiguration) throws { data = configuration.file.regularFileContents ?? Data() }
    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper { FileWrapper(regularFileWithContents: data) }
}

struct TransferView: View {
    @Bindable var model: VaultModel
    @State private var document: ExportDocument?
    @State private var csv = false
    @State private var exporting = false
    @State private var importing = false
    @State private var chosen: (data: Data, csv: Bool, summary: String)?
    @State private var note: String?
    @State private var busy = false

    var body: some View {
        List {
            Section {
                Button { export(false) } label: { Label("Export as JSON", systemImage: "square.and.arrow.up") }.wardRow()
                Button { export(true) } label: { Label("Export as CSV", systemImage: "tablecells") }.wardRow()
            } header: {
                Text("Export")
            } footer: {
                Text("The file is not encrypted. CSV holds logins and notes only. Organization items, trash and attachments are left out.")
            }
            Section {
                Button { importing = true } label: { Label("Choose a file", systemImage: "square.and.arrow.down") }.wardRow()
            } header: {
                Text("Import")
            } footer: {
                Text("An unencrypted Bitwarden JSON or CSV export. Items are added; nothing is replaced, so importing twice makes copies.")
            }
            if let note { Section { Text(note).foregroundStyle(WardPalette.muted).wardRow() } }
        }
        .wardGrouped()
        .disabled(busy)
        .overlay { if busy { ProgressView() } }
        .navigationTitle("Import and export")
        .fileExporter(isPresented: $exporting, document: document, contentType: csv ? .commaSeparatedText : .json,
                      defaultFilename: "ward-export") { result in
            document = nil
            if case .failure = result { note = "The file wasn't saved." }
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.json, .commaSeparatedText, .plainText]) { result in
            if case .success(let url) = result { read(url) }
        }
        .confirmationDialog("Import these items?", isPresented: Binding(get: { chosen != nil }, set: { if !$0 { chosen = nil } }),
                            titleVisibility: .visible) {
            Button("Import") {
                guard let chosen else { return }
                self.chosen = nil
                busy = true
                Task {
                    if await model.importVault(chosen.data, csv: chosen.csv) { note = "Imported." }
                    busy = false
                }
            }
        } message: {
            Text(chosen?.summary ?? "")
        }
    }

    private func export(_ asCSV: Bool) {
        busy = true
        note = nil
        Task {
            if let file = await model.exportVault(csv: asCSV) {
                csv = asCSV
                document = ExportDocument(file.data)
                if file.omitted > 0 { note = file.omitted == 1 ? "1 item is not in this file." : "\(file.omitted) items are not in this file." }
                exporting = true
            }
            busy = false
        }
    }
    private func read(_ url: URL) {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 20 << 20,
              let data = try? Data(contentsOf: url) else {
            note = "Ward can't read that file. Imports up to 20 MB work."
            return
        }
        let isCSV = url.pathExtension.lowercased() == "csv"
        do {
            let summary = try (isCSV ? VaultTransfer.parseCSV(data) : VaultTransfer.parseJSON(data)).summary
            note = nil
            chosen = (data, isCSV, "\(summary.total) \(summary.total == 1 ? "item" : "items") and \(summary.folders) \(summary.folders == 1 ? "folder" : "folders").")
        } catch {
            note = (error as? ImportError).map { "Not imported. \($0.description)." } ?? "Ward can't read that file."
        }
    }
}

// A decrypted attachment, previewed with the system's viewer and its share button.
struct FilePreview: UIViewControllerRepresentable {
    let url: URL
    static func cleanup(_ url: URL) {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("WardFiles", isDirectory: true).standardizedFileURL
        let parent = url.deletingLastPathComponent().standardizedFileURL
        guard parent.deletingLastPathComponent() == root else { return }
        try? FileManager.default.removeItem(at: parent)
    }
    // Once the sheet is gone, not onDisappear: a full-screen share or markup over it still needs the file.
    static func dismantleUIViewController(_ controller: UINavigationController, coordinator: Source) { cleanup(coordinator.url) }
    final class Source: NSObject, QLPreviewControllerDataSource {
        let url: URL
        init(_ url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { url as NSURL }
    }
    func makeCoordinator() -> Source { Source(url) }
    func makeUIViewController(context: Context) -> UINavigationController {
        let preview = QLPreviewController()
        preview.dataSource = context.coordinator
        return UINavigationController(rootViewController: preview)
    }
    func updateUIViewController(_ controller: UINavigationController, context: Context) {}
}
#endif
