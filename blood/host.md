# Ward local host v1

Bundle **all** of `dist/shared/` together. Open `index.html` as a top-level
document with relative local assets and local WASM enabled. Only install the
bridge for that document. Reject subframes and navigations, including remote
content. Do not inject the bridge into websites. No URL parameters required.

Requests go to `window.webkit.messageHandlers.ward.postMessage({v:1,id,action,payload})`.
Reply once with `window.wardReceive({v:1,id,result})` or
`window.wardReceive({v:1,id,error:"Safe message"})`. Use structured arguments,
never interpolate values into code. IDs are opaque strings. Safari installs
the same object before loading the app and calls its extension-only
`browser.runtime.sendNativeMessage` internally. Its list sets `fillOnly:true` to hide edit, copy, reveal and sync controls.
In this mode `detail` confirms the selected item and returns a Summary only.
Fill data moves directly between the native host and extension, outside the view.
Send `window.wardReceive({v:1,id:"",result:{locked:true}})` on automatic lock.
Send the same message with `locked:false` after the host unlocked the vault itself
(the Apple app's native cold-start screen). The view then calls list.
A page the app downloaded (apple/README.md, Updates) must call list when it
loads, show a button or input on every locked or sign-in screen, and mark
`ward:list` once an open list is drawn. The app takes a page that doesn't for
broken. Raise `host-version` when a page needs something here that an
installed app can't answer, so that older apps never get it.
Destroy the web view when backgrounding an unlocked vault. Native owns authorization on every
call, server state, lock timer, clipboard clearing and any fill target checks.

| action | payload | result |
|---|---|---|
| list | {} | {locked:boolean,items:Summary[],site?:string,canFill?:boolean,fillOnly?:boolean,signedOut?:boolean} |
| unlock | {} for biometric or {password} | {} then UI calls list |
| login | {server,email,password} | {} then list or TwoStep |
| twoStep | {challenge,provider,code} | {} then list or TwoStep |
| lock | {} | {} |
| openSend | {} or {id} for an already accessible Secure Note | {} opens native editor or Send list in Ward only |
| sync | {} | {} then list |
| detail | {id} | Detail |
| save | {item:Detail} (omit id for new) | {id:string} |
| copy | {id,field} (username, password, totp or notes) | {} |
| fill | {id,mode?} | {} |

Summary is `{id:string,name:string,username:string,type?:number,uris?:string[],m?:(number|null)[],used?:number,rank?:number,hasTotp?:boolean}`.
ID uniquely identifies a vault and item together, type defaults to 1 (login),
then 2 note, 3 card, 4 identity. used is a Unix timestamp in ms, rank starts
at zero. site is a trusted full page URL. No passwords, OTP seeds, notes,
private keys or tokens in summaries. Return an empty array when locked.
Detail adds optional strings password, notes, totp and revision. Send only
after authorization including any re-prompt. Save merges editable fields
with the existing record, preserving unknown fields and match modes, and
rejects stale revisions. Never use a display match as permission to fill.

Fill mode defaults to `"form"`. Modes `"username"` and `"password"` target
only the explicitly focused input in Safari. The extension records the tab
and frame at selection and rechecks them before filling. No URL or field
selector ever comes from a page message.

TwoStep is `{challenge:string,providers:number[]}`. The challenge is an opaque
short-lived handle to native login state. Provider 0 is an authenticator,
1 is email (native sends the code), 3 is YubiKey OTP and -1 verifies a new device. Return another challenge
to retry. Clear the pending state on success, timeout, lock or dismissal.
Cancel and Escape send `lock` to discard a pending challenge.
