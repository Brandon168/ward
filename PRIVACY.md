# Privacy

Ward talks only to the Bitwarden or Vaultwarden server you sign in to. It sends that server what any Bitwarden client sends: your email, a hash derived from your master password, two-step login codes, and your encrypted vault items when you add or edit them. Your master password itself never leaves the extension.

A Send uploads encrypted content, name, file name and wrapped key to the selected vault server. The server sees the size, access rules, dates, access count and optional password verifier. The private link carries the decryption secret after the #. Anyone who gets the link and any required password can open it until it expires or is revoked. Ward copies the link only on request and applies your clipboard clearing preference.

Edits made while the server can't be reached are stored in your browser profile, encrypted with your vault key, until they are sent or you discard them. An export is a file you ask for: it is not encrypted.

Your vault key and the decrypted list are kept in the browser's memory-only session storage and are removed when you lock or close the browser, unless you pick Never lock. Encrypted vault data, account settings and login tokens are stored in your browser profile.

The developer receives nothing: there is no analytics, tracking, advertising or telemetry, and no data is sold or shared with anyone.

The extension reads the page you're on only to find login fields, fill them when you ask, offer to save a login you just submitted, and answer passkey requests from that site.

Questions: https://github.com/Brandon168/ward/issues
