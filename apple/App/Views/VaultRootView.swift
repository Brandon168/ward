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
    @FocusState private var searchFocused: Bool

    var body: some View {
        Group {
            if layout.usesSplit { split } else { stack }
        }
        // Over the screen, never beside it in a stack: with the keyboard up the rail is taller than what is left, and a
        // shared stack grew to fit it and pushed the search field off the top.
        .overlay(alignment: .top) {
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
        .onChange(of: layout.usesBand) { _, _ in searchFocused = false }
        .onChange(of: model.phase) { _, phase in if phase != .open { searchFocused = false } }
        .onReceive(NotificationCenter.default.publisher(for: .wardDismissSearch)) { _ in searchFocused = false }
    }

    // Two fixed columns. NavigationSplitView lays the list over the item on a narrow unfolded screen.
    private var split: some View {
        // Chips stacked above, not inset: the lists didn't take the inset, so their first row started under the chips.
        VStack(spacing: 0) {
            if layout.usesBand {
                FilterBar(model: model)
                Divider()
            }
            columns
        }
    }

    private var columns: some View {
        HStack(spacing: 0) {
            NavigationStack { ItemListView(model: model, split: true) }
                .frame(width: min(max(layout.width * 0.42, 260), 340))
            if layout.usesBand {
                Divider().ignoresSafeArea(edges: .bottom)
            } else {
                Divider().ignoresSafeArea()
            }
            NavigationStack {
                if let id = model.selection {
                    ItemDetailView(model: model, id: id).id(id)
                } else {
                    ContentUnavailableView("Select an item", systemImage: "lock.shield")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(WardPalette.groupedBg.ignoresSafeArea())
                        .toolbar(layout.usesBand ? .hidden : .automatic, for: .navigationBar)
                }
            }
        }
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
            VaultSearchField(model: model, focused: $searchFocused)
            VaultActions(model: model).labelStyle(.iconOnly).menuStyle(.button).buttonStyle(WardIconStyle())
        }
        .frame(height: DuoLayout.barHeight)
        .padding(.leading, max(12, layout.left))
        .padding(.trailing, max(12, layout.bandTrailing))
        .padding(.top, max(0, layout.top - layout.bandLift))
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: max(layout.top, DuoLayout.barHeight), alignment: .top)
        .background(WardPalette.groupedBg)
        .frame(maxHeight: .infinity, alignment: .top)
        .ignoresSafeArea()
    }
}

// Search with its Done button: in the lifted bar, and beside the vault switcher when the side rail holds the actions.
struct VaultSearchField: View {
    @Bindable var model: VaultModel
    var focused: FocusState<Bool>.Binding
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").foregroundStyle(WardPalette.muted)
                TextField("Search vault", text: $model.search)
                    .focused(focused)
                    .submitLabel(.search)
                    .onSubmit(close)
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
            .background(KeyboardKeepAnchor())
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .onTapGesture { focused.wrappedValue = true }
            if focused.wrappedValue {
                Button("Done", action: close)
                    .font(.body.weight(.medium))
                    .foregroundStyle(WardPalette.accent)
                    .padding(.horizontal, 4)
                    .accessibilityLabel("Close keyboard")
            }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: focused.wrappedValue)
    }

    private func close() {
        focused.wrappedValue = false
        dismissKeyboard()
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
