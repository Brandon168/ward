#if os(iOS)
import SwiftUI

struct SettingsView: View {
    @Bindable var model: VaultModel
    @State private var domain = ""
    @State private var settingPIN = false
    @State private var pin = ""
    @State private var repeated = ""
    @State private var signingOut: WardAccount?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                accounts
                security
                matching
                Section("Appearance") {
                    SwiftUI.Picker("Theme", selection: setting(\.appearance)) {
                        ForEach(Appearance.allCases, id: \.self) { Text($0.title).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .wardRow()
                }
                Section("Vault") {
                    NavigationLink { VaultHealthView(model: model) } label: { Label("Vault health", systemImage: "heart.text.square") }
                        .wardRow()
                    NavigationLink { FoldersView(model: model) } label: { Label("Folders", systemImage: "folder") }
                        .wardRow()
                    NavigationLink { TransferView(model: model) } label: { Label("Import and export", systemImage: "square.and.arrow.up.on.square") }
                        .wardRow()
                    NavigationLink { PendingChangesView(model: model) } label: { Label("Waiting changes", systemImage: "clock.arrow.circlepath") }
                        .badge(model.pending.count)
                        .wardRow()
                }
                Section {
                    LabeledContent("Version", value: version).wardRow()
                }
            }
            .wardGrouped()
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .alert("Set a PIN", isPresented: $settingPIN) {
            SecureField("PIN", text: $pin)
            SecureField("Repeat PIN", text: $repeated)
            Button("Save") {
                let value = pin, matches = pin == repeated && !pin.isEmpty
                pin = ""
                repeated = ""
                if matches { Task { await model.setPIN(value) } }
                else { model.problem = "The PINs didn't match. Try again." }
            }
            Button("Cancel", role: .cancel) {
                pin = ""
                repeated = ""
            }
        } message: {
            Text("Any length works; 6 or more characters is safer.")
        }
        .alert("Ward", isPresented: Binding(get: { model.problem != nil }, set: { if !$0 { model.problem = nil } })) {
            Button("OK") {}
        } message: {
            Text(model.problem ?? "")
        }
        .confirmationDialog("Sign out of \(signingOut?.email ?? "this vault")?",
                            isPresented: Binding(get: { signingOut != nil }, set: { if !$0 { signingOut = nil } }),
                            titleVisibility: .visible, presenting: signingOut) { account in
            Button("Sign out", role: .destructive) { Task { await model.signOut(account.id) } }
        } message: { _ in
            Text("Its saved copy leaves this device. Your vault on the server isn't changed.")
        }
    }

    private var accounts: some View {
        Section("Accounts") {
            ForEach(model.accounts) { account in
                Button {
                    if account.id != model.activeAccount { Task { await model.switchAccount(account.id) } }
                } label: {
                    HStack(spacing: 10) {
                        WardAvatar(name: account.email)
                        VStack(alignment: .leading) {
                            Text(account.email).foregroundStyle(WardPalette.fg)
                            Text(account.host).font(.caption).foregroundStyle(WardPalette.muted)
                        }
                        Spacer()
                        if account.id == model.activeAccount { Image(systemName: "checkmark").accessibilityLabel("Open") }
                    }
                }
                .swipeActions { Button("Sign out") { signingOut = account }.tint(WardPalette.err) }
                .contextMenu { Button("Sign out", role: .destructive) { signingOut = account } }
                .wardRow()
            }
            Button { Task { await model.addAccount() } } label: { Label("Add account", systemImage: "plus") }.wardRow()
            if let account = model.account {
                Button("Sign out", role: .destructive) { signingOut = account }.wardRow()
            }
        }
    }

    private var security: some View {
        Section("Security") {
            Toggle("Unlock with \(Storage.biometryName)", isOn: setting(\.biometrics)).wardRow()
            Toggle("Unlock the app with a PIN", isOn: Binding(get: { model.settings.pinEnabled }, set: { on in
                if on { settingPIN = true } else { Task { await model.setPIN(nil) } }
            }))
            .wardRow()
            if model.settings.pinEnabled {
                Button("Change PIN") { settingPIN = true }.wardRow()
            }
            SwiftUI.Picker("Lock after", selection: setting(\.lockTimeout)) {
                ForEach(LockTimeout.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            .wardRow()
            Toggle("Lock when Ward leaves the screen", isOn: setting(\.lockOnBackground)).wardRow()
            Button { model.lock() } label: { Label("Lock now", systemImage: "lock") }.wardRow()
        }
    }

    private var matching: some View {
        Section {
            SwiftUI.Picker("Default match", selection: setting(\.defaultMatch)) {
                ForEach(URIMatch.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            .wardRow()
            ForEach(model.settings.blockedDomains, id: \.self) { blocked in
                Label(blocked, systemImage: "nosign").wardRow()
            }
            .onDelete { offsets in Task { await model.update { $0.blockedDomains.remove(atOffsets: offsets) } } }
            HStack {
                TextField("Block a site, e.g. example.com", text: $domain)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .onSubmit(block)
                Button("Block", action: block)
                    .buttonStyle(.borderless)
                    .disabled(VaultSettings.blockedHost(domain) == nil)
            }
            .wardRow()
        } header: {
            Text("AutoFill and matching")
        } footer: {
            Text("Ward doesn't offer to fill or save on blocked sites. These settings apply to AutoFill and Safari too.")
        }
    }

    private func block() {
        guard let host = VaultSettings.blockedHost(domain) else { return }
        domain = ""
        Task {
            await model.update { if !$0.blockedDomains.contains(host) { $0.blockedDomains.append(host) } }
        }
    }

    private func setting<T>(_ path: WritableKeyPath<VaultSettings, T>) -> Binding<T> {
        Binding(get: { model.settings[keyPath: path] },
                set: { value in Task { await model.update { $0[keyPath: path] = value } } })
    }

    private var version: String {
        let info = Bundle.main.infoDictionary ?? [:]
        let version = info["CFBundleShortVersionString"] as? String ?? "–"
        return (info["CFBundleVersion"] as? String).map { "\(version) (\($0))" } ?? version
    }
}

// What is worth fixing, worked out on this device.
struct VaultHealthView: View {
    @Bindable var model: VaultModel
    @State private var health: VaultHealth?

    var body: some View {
        List {
            if let health {
                group("Reused passwords", health.reused.flatMap { $0.map(\.id) })
                group("Weak passwords", health.weak.map(\.entry.id))
                group("Unsecured (http) websites", health.insecure.map(\.id))
                group("No one-time code or passkey", health.missingTwoFactor.map(\.id))
            } else {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
        }
        .wardGrouped()
        .navigationTitle("Vault health")
        .task { health = await model.health() }
    }

    private func group(_ title: String, _ ids: [String]) -> some View {
        Section {
            if ids.isEmpty {
                Label("Nothing to fix", systemImage: "checkmark.circle").foregroundStyle(WardPalette.ok).wardRow()
            }
            ForEach(ids, id: \.self) { id in
                if let item = model.item(id) {
                    Button {
                        model.sheet = nil
                        model.filter = .all
                        model.search = ""
                        Task { await model.open(id) }
                    } label: {
                        ItemRow(item: item)
                    }
                    .wardRow()
                }
            }
        } header: {
            Text("\(title) (\(ids.count))")
        }
    }
}
#endif
