import SafariServices

final class Handler: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context: NSExtensionContext) {
        Task.detached(priority:.userInitiated) {
            let response = NSExtensionItem()
            let input = context.inputItems.first as? NSExtensionItem
            let message = input?.userInfo?[SFExtensionMessageKey] as? Object ?? [:]
            do { response.userInfo = [SFExtensionMessageKey:try await self.handle(message)] }
            catch { response.userInfo = [SFExtensionMessageKey:["error":"Open Ward to sign in or unlock, then try again."]] }
            context.completeRequest(returningItems:[response])
        }
    }
    private func handle(_ request: Object) async throws -> Object {
        guard request["v"] as? Int == 1, let tab = request["tab"] as? Int, tab >= 0 else { throw Failure.invalid }
        let target = try request.required("target")
        let site = try Site(target)
        let store = try Storage.shared()
        if request.str("action") == "lock" { try store.revoke(); return [:] }
        if request.str("action") == "send" {
            return try await SendBridge.run(request,store:store,target:target,tab:tab)
        }
        guard let state = try store.read()?.ruled(store) else { throw Failure.locked }
        switch request.str("action") {
        case "unlock":
            let key: VaultKey
            if let password = request["password"] as? String { key = try state.unlock(password:password) }
            else {
                guard store.settings().biometrics else { throw Failure.authentication }
                key = try state.biometric(store)
            }
            let vault = try Vault(state,key)
            let page = try vault.widen(site)
            let eligible = vault.rules.blocks(site.host) ? [] :
                vault.active.filter { $0.allowed && ($0.type == 3 || $0.type == 4 || $0.matches(page)) }
            let selection = Selection(target:target,tab:tab,version:state.version,key:key.bytes,
                                      until:Date().addingTimeInterval(60),uptime:ProcessInfo.processInfo.systemUptime)
            guard try store.isCurrent(state.version) else { throw Failure.locked }
            return try ["ticket":selection.seal(store),"items":eligible.map(\.summary)]
        case "fill":
            let key = try Selection.open(request.required("ticket"),storage:store,state:state,target:target,tab:tab)
            let id = try request.required("id")
            let vault = try Vault(state,key,only:id)
            let result = try vault.find(id).fill(vault.widen(site),mode:request.str("mode"),tokens:request["tokens"] as? [String] ?? [])
            guard try store.isCurrent(state.version) else { throw Failure.locked }
            return result
        default: throw Failure.unsupported
        }
    }
}
