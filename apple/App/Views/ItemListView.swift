#if os(iOS)
import SwiftUI

struct ItemListView: View {
    @Bindable var model: VaultModel
    let split: Bool
    @Environment(\.duoLayout) private var layout
    @State private var deleting: VaultItem?
    @State private var deletingPicked = false
    @FocusState private var searchFocused: Bool

    // The rail holds the actions, so a title bar would be an almost empty row: the vault switcher and search share one.
    private var searchRow: Bool { layout.usesRail && !layout.usesBand }

    var body: some View {
        // Stacked, not inset: inside the list's safe area the chips never drew under the search drawer.
        // In open portrait (usesBand), VaultScreen places FilterBar full-width above the split instead.
        VStack(spacing: 0) {
            if searchRow {
                HStack(spacing: 10) {
                    if !model.accounts.isEmpty { AccountPill(model: model) }
                    VaultSearchField(model: model, focused: $searchFocused)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 2)
            }
            if !layout.usesBand { FilterBar(model: model) }
            list
                .refreshable { await model.refresh() }
                .overlay { empty }
        }
            .background(WardPalette.groupedBg.ignoresSafeArea())
            .navigationTitle(split ? "Ward" : title)
            .navigationBarTitleDisplayMode(.inline)
            // Beside the clock the lifted bar carries search and actions instead; beside the rail, the search row does.
            .toolbar(layout.usesBand || searchRow ? .hidden : .automatic, for: .navigationBar)
            .modifier(SystemSearch(model: model, enabled: !layout.usesBand && !searchRow))
            .onReceive(NotificationCenter.default.publisher(for: .wardDismissSearch)) { _ in searchFocused = false }
            .onChange(of: model.phase) { _, phase in if phase != .open { searchFocused = false } }
            .onChange(of: searchRow) { _, _ in searchFocused = false }
            .toolbar {
                if !model.accounts.isEmpty {
                    ToolbarItem(placement: .topBarLeading) { AccountPill(model: model) }
                }
                if !layout.usesRail {
                    ToolbarItemGroup(placement: .topBarTrailing) { VaultActions(model: model) }
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                // The toolbar is hidden beside the clock, so the vault switcher sits under the list.
                if layout.usesBand && model.accounts.count > 1 {
                    AccountPill(model: model).padding(.vertical, 6).frame(maxWidth: .infinity).background(.bar)
                }
            }
            .confirmationDialog("Delete \(deleting?.name ?? "this item") permanently?",
                                isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                                titleVisibility: .visible, presenting: deleting) { item in
                Button("Delete permanently", role: .destructive) { Task { await model.deletePermanently(item.id) } }
            } message: { _ in
                Text("This can't be undone.")
            }
    }

    private var title: String {
        switch model.filter {
        case .all, .type: return "Ward"
        case .favorites: return "Favorites"
        case .folder(let id): return model.folderName(id)
        case .collection(let id): return model.collections.first { $0.id == id }?.name ?? "Collection"
        case .archived: return "Archive"
        case .trash: return "Trash"
        }
    }

    @ViewBuilder private var list: some View {
        if let picked = model.picked {
            List(selection: Binding(get: { picked }, set: { model.picked = $0 })) { rows }
                .listStyle(.insetGrouped)
                .wardGrouped()
                .wardBandTopMargin(layout.usesBand || searchRow)
                .environment(\.editMode, .constant(.active))
                .safeAreaInset(edge: .bottom, spacing: 0) { bulkBar(picked.count) }
        } else {
            List { rows }
                .listStyle(.insetGrouped)
                .wardGrouped()
                .wardBandTopMargin(layout.usesBand || searchRow)
        }
    }

    private var rows: some View {
        let items = model.visible
        return Section {
            ForEach(items) { item in
                Group {
                    if model.picked != nil { ItemRow(item: item) }
                    else if split { Button { dismissKeyboard(); model.selection = item.id } label: { ItemRow(item: item) }.tint(WardPalette.fg) }
                    else { NavigationLink(value: item.id) { ItemRow(item: item) } }
                }
                    .listRowBackground(split && model.selection == item.id ? WardPalette.raised : WardPalette.row)
                    .swipeActions(edge: .leading, allowsFullSwipe: true) { leading(item) }
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) { trailing(item) }
                    .contextMenu { menu(item) }
            }
        } footer: {
            if !items.isEmpty {
                HStack {
                    Text(items.count == 1 ? "1 item" : "\(items.count) items")
                    if model.syncing { ProgressView().controlSize(.mini) }
                }
            }
        }
    }

    // What can be done to everything ticked.
    private func bulkBar(_ count: Int) -> some View {
        HStack {
            Button("Done") { model.picked = nil }
            Spacer()
            Text("\(count) selected").font(.footnote).foregroundStyle(WardPalette.muted)
            Spacer()
            Button("All") { model.picked = Set(model.visible.map(\.id)) }
            Menu {
                if model.filter == .trash {
                    Button { Task { await model.apply(.restore) } } label: { Label("Restore", systemImage: "arrow.uturn.backward") }
                    Button(role: .destructive) { deletingPicked = true } label: { Label("Delete permanently", systemImage: "trash.slash") }
                } else {
                    Button { Task { await model.apply(.favorite) } } label: { Label("Favorite", systemImage: "star") }
                    Menu {
                        Button("No folder") { Task { await model.apply(.move(nil)) } }
                        ForEach(model.folders) { folder in Button(folder.name) { Task { await model.apply(.move(folder.id)) } } }
                    } label: { Label("Move to folder", systemImage: "folder") }
                    if model.filter == .archived {
                        Button { Task { await model.apply(.unarchive) } } label: { Label("Unarchive", systemImage: "tray.and.arrow.up") }
                    } else {
                        Button { Task { await model.apply(.archive) } } label: { Label("Archive", systemImage: "archivebox") }
                    }
                    Button(role: .destructive) { Task { await model.apply(.trash) } } label: { Label("Move to trash", systemImage: "trash") }
                }
            } label: {
                Image(systemName: "ellipsis.circle").frame(width: 36, height: 36)
            }
            .disabled(count == 0)
            .accessibilityLabel("Actions for selected items")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(.bar)
        .confirmationDialog("Delete the selected items permanently?", isPresented: $deletingPicked, titleVisibility: .visible) {
            Button("Delete permanently", role: .destructive) { Task { await model.apply(.delete) } }
        } message: {
            Text("This can't be undone.")
        }
    }

    @ViewBuilder private func leading(_ item: VaultItem) -> some View {
        if !item.isTrashed {
            if item.type == .login && item.viewPassword {
                Button { Task { await model.copy(.password, of: item.id) } } label: { Label("Copy password", systemImage: "key") }
                    .tint(WardPalette.accent)
            }
            if item.edit {
                Button { Task { await model.toggleFavorite(item.id) } } label: {
                    Label(item.favorite ? "Unfavorite" : "Favorite", systemImage: item.favorite ? "star.slash" : "star")
                }
                .tint(.orange)
            }
        }
    }

    @ViewBuilder private func trailing(_ item: VaultItem) -> some View {
        if item.edit {
            if item.isTrashed {
                Button { deleting = item } label: { Label("Delete permanently", systemImage: "trash.slash") }
                    .tint(WardPalette.err)
                Button { Task { await model.restore(item.id) } } label: { Label("Restore", systemImage: "arrow.uturn.backward") }
                    .tint(WardPalette.ok)
            } else {
                Button { Task { await model.trash(item.id) } } label: { Label("Move to trash", systemImage: "trash") }
                    .tint(WardPalette.err)
                Button { Task { await model.setArchived(item.id, !item.isArchived) } } label: {
                    Label(item.isArchived ? "Unarchive" : "Archive", systemImage: item.isArchived ? "tray.and.arrow.up" : "archivebox")
                }
                .tint(.indigo)
            }
        }
    }

    @ViewBuilder private func menu(_ item: VaultItem) -> some View {
        if !item.isTrashed {
            if item.type == .login {
                if !item.username.isEmpty {
                    Button { Task { await model.copy(.username, of: item.id) } } label: { Label("Copy username", systemImage: "person") }
                }
                if item.viewPassword {
                    Button { Task { await model.copy(.password, of: item.id) } } label: { Label("Copy password", systemImage: "key") }
                }
                if item.hasTotp {
                    Button { Task { await model.copy(.totp, of: item.id) } } label: { Label("Copy one-time code", systemImage: "clock") }
                }
                if let url = item.uris.first?.url {
                    Link(destination: url) { Label("Open website", systemImage: "safari") }
                }
            }
            if item.edit {
                Button { Task { await model.edit(item.id) } } label: { Label("Edit", systemImage: "pencil") }
                Button { Task { await model.toggleFavorite(item.id) } } label: {
                    Label(item.favorite ? "Unfavorite" : "Favorite", systemImage: item.favorite ? "star.slash" : "star")
                }
            }
            Button { Task { await model.clone(item.id) } } label: { Label("Clone", systemImage: "plus.square.on.square") }
        }
        if item.edit {
            Divider()
            if item.isTrashed {
                Button { Task { await model.restore(item.id) } } label: { Label("Restore", systemImage: "arrow.uturn.backward") }
                Button(role: .destructive) { deleting = item } label: { Label("Delete permanently", systemImage: "trash.slash") }
            } else {
                Button { Task { await model.setArchived(item.id, !item.isArchived) } } label: {
                    Label(item.isArchived ? "Unarchive" : "Archive", systemImage: "archivebox")
                }
                Button(role: .destructive) { Task { await model.trash(item.id) } } label: { Label("Move to trash", systemImage: "trash") }
            }
        }
    }

    @ViewBuilder private var empty: some View {
        if model.phase == .loading {
            ProgressView("Loading vault…")
        } else if model.visible.isEmpty {
            if !model.search.isEmpty {
                ContentUnavailableView {
                    Label("No matches", systemImage: "magnifyingglass")
                } description: {
                    Text("Nothing here matches “\(model.search)”.")
                } actions: {
                    Button("Clear search") { model.search = "" }.buttonStyle(.bordered)
                }
            } else {
                switch model.filter {
                case .trash:
                    ContentUnavailableView("Trash is empty", systemImage: "trash",
                                           description: Text("Items moved to trash stay here for 30 days."))
                case .archived:
                    ContentUnavailableView("Nothing archived", systemImage: "archivebox")
                default:
                    ContentUnavailableView {
                        Label(model.filter == .favorites ? "No favorites yet" : "No items", systemImage: "lock.shield")
                    } actions: {
                        Button("New item") {
                            if case .type(let type) = model.filter { model.newItem(type) } else { model.newItem() }
                        }
                        .buttonStyle(.borderedProminent)
                    }
                }
            }
        }
    }
}

private struct SystemSearch: ViewModifier {
    @Bindable var model: VaultModel
    let enabled: Bool
    @State private var presented = false

    func body(content: Content) -> some View {
        if enabled {
            content.searchable(text: $model.search, isPresented: $presented,
                               placement: .navigationBarDrawer(displayMode: .always), prompt: "Search vault")
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .onReceive(NotificationCenter.default.publisher(for: .wardDismissSearch)) { _ in
                    if presented && model.search.isEmpty { presented = false }
                }
                .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
                    if presented && model.search.isEmpty { presented = false }
                }
                .onChange(of: model.phase) { _, phase in
                    if phase != .open { presented = false }
                }
        } else {
            content
        }
    }
}

struct ItemRow: View {
    let item: VaultItem
    var body: some View {
        HStack(spacing: 10) {
            WardAvatar(name: item.name, type: item.type)
            VStack(alignment: .leading, spacing: 1) {
                Text(item.name).font(.body).foregroundStyle(WardPalette.fg).lineLimit(1)
                if !item.subtitle.isEmpty {
                    Text(item.subtitle).font(.caption).foregroundStyle(WardPalette.muted).lineLimit(1)
                }
            }
            Spacer(minLength: 4)
            if item.favorite {
                Image(systemName: "star.fill").font(.caption).foregroundStyle(.orange).accessibilityLabel("Favorite")
            }
            if item.hasTotp {
                Image(systemName: "clock").font(.caption).foregroundStyle(WardPalette.muted).accessibilityLabel("Has one-time code")
            }
        }
        .accessibilityElement(children: .combine)
    }
}

// Matching pills, scrolling sideways. Switching filters glides the highlight.
struct FilterBar: View {
    @Bindable var model: VaultModel
    @Namespace private var space
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(VaultFilter.chips, id: \.self) { filter in
                    pill(label(filter), selected: model.filter == filter) { model.filter = filter }
                }
                Menu {
                    Button("No folder") { dismissKeyboard(); model.filter = .folder(nil) }
                    ForEach(model.folders) { folder in
                        Button(folder.name) { dismissKeyboard(); model.filter = .folder(folder.id) }
                    }
                    if !model.collections.isEmpty {
                        Section("Collections") {
                            ForEach(model.collections) { collection in
                                Button(collection.name) { dismissKeyboard(); model.filter = .collection(collection.id) }
                            }
                        }
                    }
                } label: {
                    chip(folderLabel, selected: inFolder)
                }
                pill("Archived", selected: model.filter == .archived) { model.filter = .archived }
                pill("Trash", selected: model.filter == .trash) { model.filter = .trash }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 6)
        }
        .scrollIndicators(.hidden)
        .scrollDismissesKeyboard(.interactively)
        // Without this the chips slide on under the clock and camera beside them.
        .clipped()
        .background(WardPalette.groupedBg)
        .animation(reduceMotion ? nil : .timingCurve(0.2, 0, 0, 1, duration: 0.18), value: model.filter)
    }

    private var inFolder: Bool {
        switch model.filter {
        case .folder, .collection: return true
        default: return false
        }
    }
    private var folderLabel: String {
        switch model.filter {
        case .folder(let id): return model.folderName(id)
        case .collection(let id): return model.collections.first { $0.id == id }?.name ?? "Folders"
        default: return "Folders"
        }
    }
    private func label(_ filter: VaultFilter) -> String {
        if case .type(let type) = filter { return type.plural }
        return filter == .favorites ? "Favorites" : "All"
    }
    private func pill(_ text: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button {
            dismissKeyboard()
            action()
        } label: { chip(text, selected: selected) }
            .buttonStyle(.plain)
            .accessibilityAddTraits(selected ? .isSelected : [])
    }
    private func chip(_ text: String, selected: Bool) -> some View {
        Text(text)
            .font(.subheadline.weight(.medium))
            .lineLimit(1)
            .padding(.horizontal, 12)
            .frame(minHeight: 32)
            .foregroundStyle(selected ? .white : WardPalette.fg)
            .background {
                Capsule().fill(WardPalette.raised)
                if selected { Capsule().fill(WardPalette.accent).matchedGeometryEffect(id: "pill", in: space) }
            }
    }
}

// Which vault is open, and the others.
struct AccountPill: View {
    @Bindable var model: VaultModel

    var body: some View {
        Menu {
            ForEach(model.accounts) { account in
                Button {
                    if account.id != model.activeAccount { Task { await model.switchAccount(account.id) } }
                } label: {
                    if account.id == model.activeAccount { Label("\(account.email) · \(account.host)", systemImage: "checkmark") }
                    else { Text("\(account.email) · \(account.host)") }
                }
            }
            Divider()
            Button { Task { await model.addAccount() } } label: { Label("Add account", systemImage: "plus") }
        } label: {
            HStack(spacing: 6) {
                WardAvatar(name: model.account?.email ?? "?")
                if model.accounts.count > 1 {
                    Image(systemName: "chevron.up.chevron.down").font(.caption2).foregroundStyle(WardPalette.muted)
                }
            }
        }
        .accessibilityLabel("Vault: \(model.account?.email ?? "none")")
    }
}
#endif
