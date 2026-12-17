// Zephir end-to-end encryption (browser WebCrypto only).
//
// Every device has two P-256 key pairs, made on the device; private keys are
// non-extractable and never leave it:
//   sign  - ECDSA, proves who sent a message and logs the device in
//   enc   - ECDH, lets others encrypt to this device
// A user's id is SHA-256(signPub "." encPub), so the server cannot swap keys
// for an id without the id changing.
//
// Each message gets a fresh random AES-256-GCM content key. That key is
// wrapped separately for every member (including the sender) using ECDH
// between a one-off ephemeral key and the member's enc key, then HKDF.
// The whole envelope is signed with the sender's ECDSA key.

const subtle = crypto.subtle;
const te = new TextEncoder();
const td = new TextDecoder();

export const b64u = {
  enc(buf) {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  dec(str) {
    const s = atob(String(str).replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  },
};

export async function sha256hex(text) {
  const d = new Uint8Array(await subtle.digest('SHA-256', te.encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const userIdFor = (signPub, encPub) => sha256hex(`${signPub}.${encPub}`);

/** True when the keys a server handed us really belong to this id. */
export async function keysMatchId(user) {
  return !!user && (await userIdFor(user.signPub, user.encPub)) === user.id;
}

// ---- identity storage (IndexedDB; CryptoKey objects stay non-extractable) ----

function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('zephir', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function kv(mode, fn) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', mode);
    const req = fn(tx.objectStore('kv'));
    tx.oncomplete = () => { db.close(); resolve(req?.result); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

export const loadIdentity = () => kv('readonly', (s) => s.get('identity'));
export const saveIdentity = (identity) => kv('readwrite', (s) => s.put(identity, 'identity'));
export const forgetIdentity = () => kv('readwrite', (s) => s.delete('identity'));

export async function createIdentity() {
  const sign = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const enc = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const signPub = b64u.enc(await subtle.exportKey('raw', sign.publicKey));
  const encPub = b64u.enc(await subtle.exportKey('raw', enc.publicKey));
  return { sign, enc, signPub, encPub, userId: await userIdFor(signPub, encPub) };
}

export async function signText(identity, text) {
  const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, identity.sign.privateKey, te.encode(text));
  return b64u.enc(sig);
}

const pubCache = new Map();
async function importPub(b64, alg) {
  const k = `${alg}:${b64}`;
  if (!pubCache.has(k)) {
    const params = alg === 'ECDSA' ? { name: 'ECDSA', namedCurve: 'P-256' } : { name: 'ECDH', namedCurve: 'P-256' };
    const usages = alg === 'ECDSA' ? ['verify'] : [];
    pubCache.set(k, subtle.importKey('raw', b64u.dec(b64), params, false, usages));
  }
  return pubCache.get(k);
}

async function wrapKeyFor(privateKey, publicKey, convId, recipientId) {
  const bits = await subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256);
  const hk = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: te.encode(`zephir:${convId}`), info: te.encode(`zephir-wrap:${recipientId}`) },
    hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
}

function sigInput(env) {
  const keys = Object.keys(env.keys).sort().map((id) => `${id}:${env.keys[id].iv}:${env.keys[id].w}`).join(',');
  return `zephir-msg:v1|${env.conv}|${env.from}|${env.eph}|${env.iv}|${env.ct}|${keys}`;
}

/**
 * Encrypt `payload` (any JSON value) for `members` (array of {id, encPub}).
 * Returns the envelope as bytes, ready to send.
 */
export async function sealMessage(identity, convId, members, payload) {
  const contentKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const rawKey = await subtle.exportKey('raw', contentKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(convId) }, contentKey, te.encode(JSON.stringify(payload)));

  const eph = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const keys = {};
  for (const m of members) {
    const wk = await wrapKeyFor(eph.privateKey, await importPub(m.encPub, 'ECDH'), convId, m.id);
    const wiv = crypto.getRandomValues(new Uint8Array(12));
    const w = await subtle.encrypt({ name: 'AES-GCM', iv: wiv }, wk, rawKey);
    keys[m.id] = { iv: b64u.enc(wiv), w: b64u.enc(w) };
  }
  new Uint8Array(rawKey).fill(0);

  const env = {
    v: 1,
    conv: convId,
    from: identity.userId,
    eph: b64u.enc(await subtle.exportKey('raw', eph.publicKey)),
    iv: b64u.enc(iv),
    ct: b64u.enc(ct),
    keys,
  };
  env.sig = await signText(identity, sigInput(env));
  return te.encode(JSON.stringify(env));
}

/**
 * Verify and decrypt an envelope. `sender` is the {id, signPub} the server says
 * sent it. Throws if the signature, conversation or recipient key is wrong.
 */
export async function openMessage(identity, convId, sender, bytes) {
  const env = JSON.parse(td.decode(bytes));
  if (env.v !== 1 || env.conv !== convId || env.from !== sender.id) throw new Error('ENVELOPE_MISMATCH');
  const ok = await subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' }, await importPub(sender.signPub, 'ECDSA'),
    b64u.dec(env.sig), te.encode(sigInput(env))
  );
  if (!ok) throw new Error('BAD_SIGNATURE');
  const mine = env.keys[identity.userId];
  if (!mine) throw new Error('NOT_FOR_ME');
  const wk = await wrapKeyFor(identity.enc.privateKey, await importPub(env.eph, 'ECDH'), convId, identity.userId);
  const rawKey = await subtle.decrypt({ name: 'AES-GCM', iv: b64u.dec(mine.iv) }, wk, b64u.dec(mine.w));
  const ck = await subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt']);
  new Uint8Array(rawKey).fill(0);
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: b64u.dec(env.iv), additionalData: te.encode(convId) }, ck, b64u.dec(env.ct));
  return JSON.parse(td.decode(pt));
}

/** Short code both people in a DM can compare to be sure no one is in the middle. */
export async function safetyCode(a, b) {
  const [x, y] = [a, b].sort((p, q) => (p.id < q.id ? -1 : 1));
  const h = await sha256hex(`${x.signPub}.${x.encPub}|${y.signPub}.${y.encPub}`);
  return h.slice(0, 20).match(/.{4}/g).join(' ').toUpperCase();
}
