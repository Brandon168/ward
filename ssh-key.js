// SSH keys (item type 5), loaded when an SSH key form opens. A new key is Ed25519, written in OpenSSH's own format
// (unencrypted, as Bitwarden stores it). The public key and fingerprint of a pasted key are read from the file's
// header, which holds the public key in the clear even when the key has a passphrase.
import { b64, unb64 } from './bw.js';

const te = new TextEncoder(), td = new TextDecoder();
const MAGIC = 'openssh-key-v1\0';
const bytes = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), at += p.length;
  return out;
};
const u32 = (n) => new Uint8Array([n >>> 24, n >>> 16, n >>> 8, n]);
const str = (v) => { const data = typeof v === 'string' ? te.encode(v) : v; return bytes(u32(data.length), data); };
const reader = (data) => {
  let at = 0;
  const num = () => {
    if (at + 4 > data.length) throw new Error('Damaged key');
    at += 4;
    return new DataView(data.buffer, data.byteOffset + at - 4).getUint32(0);
  };
  return { num, str: () => { const n = num(); if (at + n > data.length) throw new Error('Damaged key'); return data.subarray(at, (at += n)); } };
};

export async function fingerprint(publicBlob) {
  return 'SHA256:' + b64(await crypto.subtle.digest('SHA-256', publicBlob)).replace(/=+$/, '');
}

// The stored fields for an OpenSSH private key file.
export async function parseSshKey(text) {
  const body = String(text).match(/-----BEGIN OPENSSH PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END OPENSSH PRIVATE KEY-----/)?.[1];
  if (!body) throw new Error('Paste a private key in OpenSSH format (-----BEGIN OPENSSH PRIVATE KEY-----)');
  const data = unb64(body.replace(/\s/g, ''));
  if (td.decode(data.subarray(0, MAGIC.length)) !== MAGIC) throw new Error('Damaged key');
  const r = reader(data.subarray(MAGIC.length));
  r.str(); r.str(); r.str(); // cipher, kdf, kdf options
  if (r.num() !== 1) throw new Error('The file holds more than one key');
  const blob = r.str(), type = td.decode(reader(blob).str());
  return { privateKey: String(text).trim() + '\n', publicKey: `${type} ${b64(blob)}`, keyFingerprint: await fingerprint(blob) };
}

export async function generateSshKey(comment = '') {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const seed = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).slice(-32);
  const blob = bytes(str('ssh-ed25519'), str(pub)), check = crypto.getRandomValues(new Uint8Array(4));
  let secret = bytes(check, check, str('ssh-ed25519'), str(pub), str(bytes(seed, pub)), str(comment));
  secret = bytes(secret, Uint8Array.from({ length: (8 - secret.length % 8) % 8 }, (_, n) => n + 1));
  const file = bytes(te.encode(MAGIC), str('none'), str('none'), str(''), u32(1), str(blob), str(secret));
  return parseSshKey(`-----BEGIN OPENSSH PRIVATE KEY-----\n${b64(file).match(/.{1,70}/g).join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`);
}
