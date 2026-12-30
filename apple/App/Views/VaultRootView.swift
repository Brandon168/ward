#if os(iOS)
import SwiftUI

// The open vault: two columns on an unfolded Duo or a wide screen, one stack with the system's edge-swipe back
// otherwise. The host supplies what shows while locked (the Gate) and calls model.load() after unlocking.
struct VaultRootView<Locked: View>: View {
    @Bindable var model: VaultModel
    @ViewBuilder var locked: () -> Locked

    var body: some View {
        content
            .wardDuoLayout()
            .tint(WardPalette.accent)
            .wardAppearance(model.settings.appearance)
            // Locking is never animated, so nothing secret lingers.
            .transaction(value: model.phase) { if model.phase == .locked { $0.disablesAnimations = true } }
            .task { await model.load() }
    }

    @ViewBuilder private var content: some View {
        if model.phase == .locked {
            locked()
        } else {
            VaultScreen(model: model)
        }
    }
}

extension VaultRootView where Locked == LockedPlaceholder {
    init(model: VaultModel) { self.init(model: model) { LockedPlaceholder() } }
}

struct LockedPlaceholder: View {
    var body: some View {
        ContentUnavailableView("Ward is locked", systemImage: "lock.shield")
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(WardPalette.bg.ignoresSafeArea())
    }
}

private struct VaultScreen: View {
    @Bindable var model: VaultModel
    @Environment(\.duoLayout) private var layout

    var body: some View {
        ZStack {
            if layout.usesSplit { split } else { stack }
            // In one column an open item has the system's Back button in that same gutter.
            if layout.usesRail && (layout.usesSplit || model.selection == nil) {
                WardRail(layout: layout) { VaultActions(model: model).menuStyle(.button).buttonStyle(WardIconStyle()) }
            }
            if layout.usesBand { band }
        }
        .background(WardPalette.groupedBg.ignoresSafeArea())
        .sheet(item: $model.sheet) { sheet in
            SheetContent(model: model, sheet: sheet)
        }
        // A sheet shows its own problems; this one can't present over it.
        .alert("Ward", isPresented: Binding(get: { model.problem != nil && model.sheet == nil },
                                            set: { if !$0 { model.problem = nil } })) {
            Button("OK") {}
        } message: {
            Text(model.problem ?? "")
        }
    }

    private var split: some View {
        NavigationSplitView(columnVisibility: .constant(.all)) {
            ItemListView(model: model, split: true)
                .navigationSplitViewColumnWidth(min: 260, ideal: 310, max: 380)
                .toolbar(removing: .sidebarToggle)
        } detail: {
            NavigationStack {
                if let id = model.selection {
                    ItemDetailView(model: model, id: id).id(id)
                } else {
                    ContentUnavailableView("Select an item", systemImage: "lock.shield")
                        .background(WardPalette.groupedBg.ignoresSafeArea())
                        .toolbar(layout.usesBand ? .hidden : .automatic, for: .navigationBar)
                }
            }
        }
        .navigationSplitViewStyle(.balanced)
        // A narrow unfolded screen must not collapse back into one column.
        .environment(\.horizontalSizeClass, .regular)
    }

    private var stack: some View {
        NavigationStack(path: Binding(get: { model.selection.map { [$0] } ?? [] },
                                      set: { model.selection = $0.last })) {
            ItemListView(model: model, split: false)
                .navigationDestination(for: String.self) { id in
                    ItemDetailView(model: model, id: id).id(id)
                }
        }
    }

    // Open portrait: search and actions move up beside the clock and camera.
    private var band: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").foregroundStyle(WardPalette.muted)
                TextField("Search vault", text: $model.search)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                if !model.search.isEmpty {
                    Button { model.search = "" } label: { Image(systemName: "xmark.circle.fill") }
                        .foregroundStyle(WardPalette.muted)
                        .accessibilityLabel("Clear search")
                }
            }
            .padding(.horizontal, 10)
            .frame(height: 40)
            .background(WardPalette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            VaultActions(model: model).labelStyle(.iconOnly).menuStyle(.button).buttonStyle(WardIconStyle())
        }
        .frame(height: DuoLayout.barHeight)
        .padding(.leading, max(12, layout.left))
        .padding(.trailing, max(12, layout.bandTrailing))
        .padding(.top, max(0, layout.top - layout.bandLift))
        .frame(maxHeight: .infinity, alignment: .top)
        .ignoresSafeArea()
    }
}

// New item, generator and the rest: in the toolbar, the side rail or the lifted bar.
struct VaultActions: View {
    @Bindable var model: VaultModel

    var body: some View {
        Menu {
            ForEach(ItemType.allCases, id: \.self) { type in
                Button { model.newItem(type) } label: { Label(type.title, systemImage: type.symbol) }
            }
        } label: {
            Label("New item", systemImage: "plus")
        }
        Button { model.sheet = .generator } label: { Label("Generator", systemImage: "wand.and.stars") }
        Menu {
            Button { Task { await model.refresh() } } label: { Label("Sync", systemImage: "arrow.triangle.2.circlepath") }
            Button { Task { await model.openSend() } } label: { Label("Send", systemImage: "paperplane") }
            Button { model.picked = [] } label: { Label("Select items", systemImage: "checkmark.circle") }
            Button { model.sheet = .settings } label: { Label("Settings", systemImage: "gearshape") }
        } label: {
            Label("More", systemImage: "ellipsis")
        }
        Button { model.lock() } label: { Label("Lock", systemImage: "lock") }
    }
}

// Blank the moment the vault locks, while the sheet is still sliding away.
private struct SheetContent: View {
    @Bindable var model: VaultModel
    let sheet: VaultSheet

    var body: some View {
        Group {
            if model.phase != .open {
                WardPalette.bg.ignoresSafeArea()
            } else {
                switch sheet {
                case .edit(let item): ItemEditView(model: model, item: item)
                case .generator: GeneratorView(email: model.account?.email ?? "", copy: { model.copy($0) })
                case .settings: SettingsView(model: model)
                case .file(let url): FilePreview(url: url).ignoresSafeArea()
                }
            }
        }
        .tint(WardPalette.accent)
        .wardAppearance(model.settings.appearance)
    }
}

#Preview {
    VaultRootView(model: VaultModel(backend: SampleVaultBackend()))
}
#endif
