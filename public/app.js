// Zephir web client. Messages exist only in this page's memory: nothing is
// written to localStorage, IndexedDB (except this device's own keys), or cache.

import * as Z from './crypto.js';

// Path Zephir is served under when it shares a public port ('' normally).
const BASE = document.querySelector('meta[name="zephir-base"]')?.content || '';
const DEFAULT_COLOR = '#00FF66';
const MAX_FILE = 10 * 1024 * 1024;
const COLOR_PRESETS = [
  ['Phosphor Green', '#00FF66'], ['Matrix Lime', '#7CFF00'], ['Cyan CRT', '#00E5FF'], ['Amber VT220', '#FFB000'],
  ['Crimson Alert', '#FF3B5C'], ['Violet Signal', '#C77DFF'], ['Raw Chalk', '#E5E7EB'],
];
const EMOJI = ('😀 😂 🤣 😊 😍 😘 😎 🤔 😏 😴 😭 😡 🤯 🥳 😇 🙃 🫡 🤝 👍 👎 👏 🙏 💪 👀 🫶 ❤️ 🧡 💚 💙 💜 🖤 🤍 💔 ❤️‍🔥 🔥 ✨ ⚡ 💀 👻 👽 🤖 🎉 🎁 🍕 🍺 ☕ 🚀 🛸 🌙 ⭐ 🌈 🌊 🍀 🌹 🐍 🐺 🦊 🐱 🐶 💬 🔒 🔑 🛡️ ⚠️ ✅ ❌ ❓ 💯 🎯 🎮 🎧 📎 📷 💡 ⏳ ⌛ 🕶️ 👨‍💻 👩‍💻 🧑‍🚀 👋🏻 👋🏽 👋🏿 🏴‍☠️ 🇷🇴').split(' ');

const S = {
  info: null, identity: null, me: null, socket: null, connectedOnce: false,
  users: new Map(), convs: new Map(), msgs: new Map(), unread: new Map(),
  badUsers: new Set(), warn: new Map(), active: null, publicUrl: '', funnel: null,
  pendingFile: null, acked: new Set(), seen: new Set(), expect: null, online: false,
};

// ---------------------------------------------------------------------------
// tiny DOM helpers (text only goes in via textContent: no HTML injection)

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('--')) el.style.setProperty(k, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
}
const $ = (sel) => document.querySelector(sel);
const appRoot = () => document.getElementById('app');
function mount(...nodes) { const a = appRoot(); a.className = ''; a.replaceChildren(...nodes); }

async function getJSON(url, body) {
  const res = await fetch(BASE + url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP_${res.status}`);
  return data;
}

function toast(text) {
  const t = h('div', { class: 'toast', text });
  document.body.append(t);
  setTimeout(() => t.remove(), 2200);
}

function validColor(hex) {
  if (!/^#[0-9A-Fa-f]{6}$/.test(hex || '')) return false;
  const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b >= 45;
}
const colorOf = (u) => (u && validColor(u.color) ? u.color : DEFAULT_COLOR);

const ERRORS = {
  EXPIRED: 'This invite has expired.', USED: 'This invite was already used.', UNKNOWN_INVITE: 'This invite is not valid on this server.',
  SLOW_DOWN: 'Too many tries. Wait a minute.', NAME_REQUIRED: 'Pick a name first.', OWN_INVITE: 'That is your own invite link.',
  REMOVED: 'This device was removed by the server owner.', SLUG_TAKEN: 'That link name is in use. Pick another.',
  BAD_COLOR: 'That colour is too dark to read on black.', FORBIDDEN: 'Only the group creator or server owner can do that.',
};
const errText = (e) => ERRORS[e?.message || e] || `Error: ${e?.message || e}`;

function emit(event, payload) {
  return new Promise((resolve, reject) => {
    if (!S.socket?.connected) return reject(new Error('OFFLINE'));
    S.socket.timeout(20_000).emit(event, payload, (err, res) => {
      if (err) return reject(new Error('TIMEOUT'));
      if (!res?.ok) return reject(new Error(res?.error || 'FAILED'));
      resolve(res);
    });
  });
}

const isAndroid = /Android/i.test(navigator.userAgent);
const inApp = /ZephirApp/i.test(navigator.userAgent);

// The Android app keeps this page connected off screen and rings for us.
const native = window.ZephirNative || null;
const onScreen = () => document.visibilityState === 'visible' && (!native || native.isForeground());

/** Only the chat's name goes to the phone's notification, never the message. */
function alertMessage(conv) {
  if (native && !(onScreen() && S.active === conv.id)) native.notify(conv.id, convTitle(conv));
}
function shown() {
  if (!onScreen() || !S.active) return;
  native?.clear(S.active);
  ackVisible();
}
window.zephirShown = shown;
window.zephirWake = () => { if (S.socket && !S.socket.connected) S.socket.connect(); };
window.zephirOpen = (id) => { if (S.convs.has(id)) openConv(id); };

// ---------------------------------------------------------------------------
// start

async function main() {
  try {
    S.info = await getJSON('/api/info');
  } catch {
    return mount(screen(h('p', { class: 'danger', text: 'Cannot reach the Zephir server.' })));
  }
  S.identity = await Z.loadIdentity().catch(() => null);
  const invite = parseInvite();
  if (invite) return showJoin(invite);
  if (S.identity) return connect();
  if (S.info.ownerPort && !S.info.hasOwner) return showOwnerSetup();
  if (S.info.ownerPort) {
    return mount(screen(
      h('h2', { text: 'Owner already set up' }),
      h('p', { class: 'mid', text: 'The owner account lives in the browser where it was created. Open Zephir from the same browser on this PC.' })
    ));
  }
  mount(screen(
    h('h2', { text: 'Invite only' }),
    h('p', { class: 'mid', text: 'Zephir is private. Open the invite link or scan the group QR code someone gave you.' })
  ));
}

function screen(...kids) {
  return h('div', { class: 'screen' }, h('div', { class: 'center-card' },
    h('div', { class: 'logo' }, 'ZEPHIR://', h('span', { class: 'cursor' })),
    h('div', { class: 'dim small', text: 'RAM-ONLY • END-TO-END ENCRYPTED • INVITE ONLY' }),
    ...kids));
}

function parseInvite() {
  const m = location.pathname.slice(BASE.length).match(/^\/(j|g)\/([^/]+)\/?$/);
  if (!m) return null;
  const [token, fp] = decodeURIComponent(location.hash.slice(1)).split('.');
  if (!token) return null;
  return { kind: m[1] === 'j' ? 'dm' : 'group', id: decodeURIComponent(m[2]), token, fp: fp || '' };
}

// ---------------------------------------------------------------------------
// join via link (DM) or QR (group)

async function showJoin(inv) {
  let peek;
  try {
    peek = await getJSON('/api/invite/peek', { kind: inv.kind, id: inv.id, token: inv.token });
  } catch (e) {
    return mount(screen(
      h('h2', { class: 'danger', text: errText(e) }),
      S.identity ? h('button', { class: 'btn big', text: 'Open Zephir', onclick: () => { history.replaceState(null, '', `${BASE}/`); connect(); } }) : null
    ));
  }

  if (peek.kind === 'dm' && peek.by && !(await Z.keysMatchId(peek.by) && peek.by.id.startsWith(inv.fp))) {
    return mount(screen(h('h2', { class: 'danger', text: 'Key check failed' }),
      h('p', { text: 'The server answered with keys that do not match this invite link. Do not join. Ask your contact for a new link.' })));
  }

  const nameInput = h('input', { class: 'field', maxlength: '32', placeholder: 'e.g. ghost 👻', autocomplete: 'off' });
  const err = h('div', { class: 'err' });
  const go = h('button', { class: 'btn big', text: inv.kind === 'dm' ? 'Join DM' : 'Join group' });

  const appHint = isAndroid && !inApp && S.info.apk ? h('div', { class: 'stack' },
    h('label', { class: 'lbl', text: 'On Android? Use the app' }),
    h('a', { class: 'btn big ghost', href: `${BASE}/Zephir.apk`, style: { display: 'block', textAlign: 'center', textDecoration: 'none' }, text: '1 · Get Zephir.apk' }),
    h('a', { class: 'btn big ghost', href: `zephir://join?u=${encodeURIComponent(location.href)}`, style: { display: 'block', textAlign: 'center', textDecoration: 'none' }, text: '2 · Open this invite in the app' }),
    h('div', { class: 'dim small', text: 'Or just continue here in the browser:' })
  ) : null;

  go.onclick = async () => {
    go.disabled = true; err.textContent = '';
    try {
      const identity = S.identity || await Z.createIdentity();
      const { nonce } = await getJSON('/api/challenge');
      const res = await getJSON('/api/join', {
        kind: inv.kind, id: inv.id, token: inv.token, name: nameInput.value,
        signPub: identity.signPub, encPub: identity.encPub, nonce, sig: await Z.signText(identity, `zephir-auth:${nonce}`),
      });
      if (res.userId !== identity.userId) throw new Error('ID_MISMATCH');
      if (!S.identity) await Z.saveIdentity(identity);
      S.identity = identity;
      S.expect = { convId: res.convId, fp: inv.fp };
      history.replaceState(null, '', `${BASE}/`);
      connect(res.convId);
    } catch (e) {
      err.textContent = errText(e);
      go.disabled = false;
    }
  };
  nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') go.click(); });

  mount(screen(
    h('h2', { text: inv.kind === 'dm' ? `${peek.name} invited you to a private chat` : `Join the group “${peek.name}”` }),
    h('p', { class: 'mid small', text: inv.kind === 'dm'
      ? 'Direct messages vanish 10 minutes after they are read.'
      : `${peek.members} member${peek.members === 1 ? '' : 's'} · group messages vanish 10 minutes after they are sent.` }),
    appHint,
    S.identity ? null : [h('label', { class: 'lbl', text: 'Your name' }), nameInput],
    h('div', { style: { marginTop: '16px' } }, go),
    err,
    h('p', { class: 'dim small', text: 'Your encryption keys are made on this device and never leave it.' })
  ));
  if (!S.identity) nameInput.focus();
}

async function showOwnerSetup() {
  const nameInput = h('input', { class: 'field', maxlength: '32', placeholder: 'your name', autocomplete: 'off' });
  const err = h('div', { class: 'err' });
  const go = h('button', { class: 'btn big', text: 'Create owner account' });
  go.onclick = async () => {
    go.disabled = true; err.textContent = '';
    try {
      const identity = await Z.createIdentity();
      const { nonce } = await getJSON('/api/challenge');
      const res = await getJSON('/api/owner/setup', {
        name: nameInput.value, signPub: identity.signPub, encPub: identity.encPub, nonce,
        sig: await Z.signText(identity, `zephir-auth:${nonce}`),
      });
      if (res.userId !== identity.userId) throw new Error('ID_MISMATCH');
      await Z.saveIdentity(identity);
      S.identity = identity;
      connect();
    } catch (e) { err.textContent = errText(e); go.disabled = false; }
  };
  nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') go.click(); });
  mount(screen(
    h('h2', { text: 'Welcome. Set up your server.' }),
    h('p', { class: 'mid small', text: 'You are the owner. Pick the name people will see. Then invite them with a DM link or a group QR code.' }),
    h('label', { class: 'lbl', text: 'Your name' }), nameInput,
    h('div', { style: { marginTop: '16px' } }, go), err
  ));
  nameInput.focus();
}

// ---------------------------------------------------------------------------
// live connection

function connect(openConvId) {
  mount(screen(h('p', { class: 'dim', text: 'connecting…' })));
  const socket = window.io({
    path: `${BASE}/socket.io`,
    transports: ['websocket', 'polling'],
    auth: async (cb) => {
      try {
        const { nonce } = await getJSON('/api/challenge');
        cb({ userId: S.identity.userId, nonce, sig: await Z.signText(S.identity, `zephir-auth:${nonce}`) });
      } catch { cb({}); }
    },
  });
  S.socket = socket;

  socket.on('connect_error', (err) => {
    if (err.message === 'UNAUTHORIZED') {
      socket.disconnect();
      mount(screen(
        h('h2', { class: 'danger', text: 'This device is not on this server' }),
        h('p', { class: 'mid', text: 'It was removed by the owner, or the server was reset. You need a new invite.' }),
        h('button', { class: 'btn ghost', text: 'Forget this device', onclick: async () => { await Z.forgetIdentity(); location.href = `${BASE}/`; } })
      ));
    } else if (!S.connectedOnce) {
      mount(screen(h('p', { class: 'warn', text: 'Server unreachable. Retrying…' })));
    }
    setOnline(false);
  });
  socket.on('disconnect', () => setOnline(false));
  socket.on('connect', () => setOnline(true));

  socket.on('hello', async (d) => {
    const missed = S.connectedOnce; // reconnecting: anything new arrived while we were away
    S.connectedOnce = true;
    S.me = d.me; S.publicUrl = d.publicUrl; S.funnel = d.funnel || null;
    S.users.clear(); S.convs.clear(); S.msgs.clear(); S.acked.clear();
    for (const u of d.users) await addUser(u);
    for (const c of d.convs) addConv(c);
    renderLayout();
    for (const m of d.messages) await addMessage(m, { quiet: true, missed });
    if (S.expect) await checkExpected();
    const want = openConvId || S.active;
    if (want && S.convs.has(want)) openConv(want); else renderChat();
    openConvId = null;
    renderSide();
    native?.ready();
  });
  socket.on('msg', (m) => addMessage(m));
  socket.on('timer', ({ id, convId, readAt, expiresAt }) => {
    const m = S.msgs.get(convId)?.get(id);
    if (m) { m.readAt = readAt; m.expiresAt = expiresAt; updateTtl(m); }
  });
  socket.on('gone', ({ id, convId }) => dropMessage(convId, id));
  socket.on('conv', async ({ conv, users }) => {
    for (const u of users) await addUser(u);
    addConv(conv);
    if (S.expect) await checkExpected();
    renderSide();
    if (S.active === conv.id) renderChat();
  });
  socket.on('conv-gone', ({ convId }) => {
    for (const id of [...(S.msgs.get(convId)?.keys() || [])]) dropMessage(convId, id);
    S.convs.delete(convId); S.msgs.delete(convId); S.unread.delete(convId);
    if (S.active === convId) S.active = null;
    renderSide(); renderChat();
  });
  socket.on('user', async (u) => {
    await addUser(u);
    if (u.id === S.me?.id) S.me = u;
    renderSide();
    if (S.active) renderChat();
  });
}

function setOnline(on) {
  S.online = on;
  const el = $('#net');
  if (el) { el.textContent = on ? '' : '● reconnecting'; el.className = on ? 'dim' : 'warn small'; }
}

async function addUser(u) {
  S.users.set(u.id, u);
  if (!(await Z.keysMatchId(u))) S.badUsers.add(u.id); else S.badUsers.delete(u.id);
}

function addConv(c) {
  S.convs.set(c.id, c);
  if (!S.msgs.has(c.id)) S.msgs.set(c.id, new Map());
}

/** After joining, make sure the person whose link we used is really in the conversation. */
async function checkExpected() {
  const { convId, fp } = S.expect;
  const c = S.convs.get(convId);
  if (!c) return;
  const inviter = c.members.map((id) => S.users.get(id)).find((u) => u && fp && u.id.startsWith(fp));
  if (!inviter || S.badUsers.has(inviter.id)) S.warn.set(convId, 'KEY CHECK FAILED: the person who invited you is not who the server says. Do not trust this chat.');
  S.expect = null;
}

const convTitle = (c) => {
  if (c.type === 'group') return `#${c.name}`;
  const other = S.users.get(c.members.find((m) => m !== S.me.id));
  return other ? `@${other.name}` : '@(left)';
};

// ---------------------------------------------------------------------------
// messages (decrypted only into memory)

async function addMessage(w, { quiet = false, missed = false } = {}) {
  const conv = S.convs.get(w.convId);
  if (!conv) return;
  const box = S.msgs.get(w.convId);
  if (box.has(w.id)) return;
  const sender = S.users.get(w.senderId);
  const m = { id: w.id, convId: w.convId, senderId: w.senderId, createdAt: w.createdAt, readAt: w.readAt, expiresAt: w.expiresAt, hardExpiresAt: w.hardExpiresAt };
  try {
    if (!sender) throw new Error('UNKNOWN_SENDER');
    if (S.badUsers.has(sender.id)) throw new Error('BAD_KEYS');
    const p = await Z.openMessage(S.identity, w.convId, sender, new Uint8Array(w.env));
    m.text = typeof p.text === 'string' ? p.text.slice(0, 8000) : '';
    if (p.file && typeof p.file.data === 'string') {
      const bytes = Z.b64u.dec(p.file.data);
      const mime = String(p.file.mime || 'application/octet-stream');
      m.file = { name: String(p.file.name || 'file').slice(0, 120), mime, size: bytes.length };
      m.file.url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      bytes.fill(0);
    }
  } catch (e) {
    if (e.message === 'NOT_FOR_ME') return; // sent before we joined
    m.error = e.message === 'BAD_KEYS' ? 'sender keys failed verification - hidden' : 'could not verify this message - hidden';
  }
  box.set(m.id, m);
  const isNew = !S.seen.has(m.id) && m.senderId !== S.me.id
    && (!quiet || missed || (conv.type === 'dm' && m.readAt === null));
  S.seen.add(m.id);
  if (S.active === m.convId) {
    appendMessage(m);
    ackVisible();
  } else if (isNew) {
    S.unread.set(m.convId, (S.unread.get(m.convId) || 0) + 1);
    if (!quiet) renderSide();
  }
  // Opening the app shows waiting messages as badges; no need to ring for those.
  if (isNew && (!quiet || missed || !onScreen())) alertMessage(conv);
  updateTitle();
}

function dropMessage(convId, id) {
  const box = S.msgs.get(convId);
  const m = box?.get(id);
  if (!m) return;
  if (m.file?.url) URL.revokeObjectURL(m.file.url);
  m.text = ''; m.file = null;
  box.delete(id);
  S.seen.delete(id);
  if (box.size === 0) native?.clear(convId);
  document.getElementById(`m-${id}`)?.remove();
  if (S.active === convId && box.size === 0) renderChat();
}

function ackVisible() {
  const c = S.convs.get(S.active);
  if (!c || c.type !== 'dm' || !onScreen()) return;
  const ids = [...S.msgs.get(c.id).values()]
    .filter((m) => m.senderId !== S.me.id && m.readAt === null && !S.acked.has(m.id) && !m.error)
    .map((m) => m.id);
  if (!ids.length) return;
  ids.forEach((id) => S.acked.add(id));
  emit('read', { ids }).catch(() => ids.forEach((id) => S.acked.delete(id)));
}
document.addEventListener('visibilitychange', shown);

function ttlText(m, now = Date.now()) {
  if (m.expiresAt === null || m.expiresAt === undefined) return m.senderId === S.me.id ? 'UNREAD' : 'NEW';
  const sec = Math.max(0, Math.ceil((m.expiresAt - now) / 1000));
  return `PURGE ${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
}

function updateTtl(m) {
  const el = document.querySelector(`#m-${CSS.escape(m.id)} .ttl`);
  if (!el) return;
  el.textContent = ttlText(m);
  el.classList.toggle('soon', m.expiresAt && m.expiresAt - Date.now() < 60_000);
}

// local reaper + countdown clock
setInterval(() => {
  const now = Date.now();
  for (const [convId, box] of S.msgs) {
    for (const m of [...box.values()]) {
      if ((m.expiresAt && now >= m.expiresAt) || (m.hardExpiresAt && now >= m.hardExpiresAt)) dropMessage(convId, m.id);
      else if (S.active === convId) updateTtl(m);
    }
  }
}, 1000);

function updateTitle() {
  const n = [...S.unread.values()].reduce((a, b) => a + b, 0);
  document.title = n ? `(${n}) Zephir` : 'Zephir';
}

// ---------------------------------------------------------------------------
// layout

function renderLayout() {
  mount(h('div', { class: 'layout', id: 'layout' },
    h('aside', { class: 'side' },
      h('div', { class: 'side-head' }, h('div', { class: 'logo', text: 'ZEPHIR://' }), h('span', { id: 'net', class: 'dim' })),
      h('div', { class: 'side-list', id: 'side-list' }),
      h('div', { class: 'side-foot' },
        h('button', { class: 'btn', text: '+ Invite', onclick: () => openInvite('dm') }),
        h('button', { class: 'btn ghost', text: '+ Group', onclick: () => openInvite('group') }),
        S.me.owner && S.info.ownerPort ? h('button', { class: 'btn ghost', text: 'Admin', onclick: openAdmin }) : null),
      h('div', { class: 'me-line', id: 'me-line' })),
    h('section', { class: 'main', id: 'main' })));
  setOnline(S.online);
  renderSide();
  renderChat();
}

function renderSide() {
  const list = $('#side-list');
  if (!list) return;
  const convs = [...S.convs.values()];
  const item = (c) => h('div', { class: `conv-item${S.active === c.id ? ' active' : ''}`, onclick: () => openConv(c.id) },
    h('span', { class: 'name', text: convTitle(c) }),
    S.unread.get(c.id) ? h('span', { class: 'badge', text: String(S.unread.get(c.id)) }) : null);
  const groups = convs.filter((c) => c.type === 'group').sort((a, b) => a.name.localeCompare(b.name));
  const dms = convs.filter((c) => c.type === 'dm').sort((a, b) => convTitle(a).localeCompare(convTitle(b)));
  list.replaceChildren(...[
    h('div', { class: 'side-sec', text: 'GROUPS' }),
    groups.length ? groups.map(item) : h('div', { class: 'conv-item dim small', text: 'none yet' }),
    h('div', { class: 'side-sec', text: 'DIRECT' }),
    dms.length ? dms.map(item) : h('div', { class: 'conv-item dim small', text: 'none yet' }),
  ].flat());
  $('#me-line')?.replaceChildren(
    h('span', { class: 'swatch', style: { background: colorOf(S.me) } }),
    h('span', { class: 'bright', style: { flex: '1', overflow: 'hidden', textOverflow: 'ellipsis' }, text: S.me.name }),
    h('button', { class: 'icon-btn', title: 'Settings', text: '⚙', onclick: openSettings }));
  updateTitle();
}

function openConv(id) {
  S.active = id;
  S.unread.delete(id);
  if (onScreen()) native?.clear(id);
  $('#layout')?.classList.add('in-chat');
  renderSide();
  renderChat();
}

function renderChat() {
  const main = $('#main');
  if (!main) return;
  const c = S.convs.get(S.active);
  if (!c) {
    $('#layout')?.classList.remove('in-chat');
    main.replaceChildren(h('div', { class: 'stream' }, h('div', { class: 'empty' },
      h('div', { class: 'logo', text: 'ZEPHIR://' }),
      h('p', { text: 'Pick a chat, or invite someone.' }),
      h('p', { class: 'small', text: '+ INVITE makes a private DM link. + GROUP makes a group with a QR code people can scan to join for good.' }),
      h('p', { class: 'small', text: 'Nothing is saved. Messages live in RAM for 10 minutes and then are shredded.' }))));
    return;
  }

  const head = h('div', { class: 'chat-head' },
    h('button', { class: 'icon-btn back-btn', text: '←', onclick: () => { S.active = null; renderSide(); renderChat(); } }),
    h('span', { class: 'title', text: convTitle(c) }),
    h('span', { class: 'mode', text: c.type === 'group' ? '[RAM-ONLY • 10M FROM SEND]' : '[RAM-ONLY • 10M AFTER READ]' }),
    h('span', { class: 'spacer' }),
    c.type === 'group' ? h('button', { class: 'icon-btn', text: 'QR', title: 'Invite QR', onclick: () => showGroupQr(c) }) : null,
    c.type === 'group' ? h('button', { class: 'icon-btn', text: `${c.members.length} PPL`, title: 'Members', onclick: () => showMembers(c) }) : null,
    h('button', { class: 'icon-btn', text: c.type === 'group' ? 'LEAVE' : 'END', title: c.type === 'group' ? 'Leave group' : 'End this DM', onclick: () => leaveConv(c) }));

  const notes = [];
  if (S.warn.has(c.id)) notes.push(h('div', { class: 'safety bad', text: S.warn.get(c.id) }));
  const badMembers = c.members.filter((id) => S.badUsers.has(id));
  if (badMembers.length) notes.push(h('div', { class: 'safety bad', text: 'A member’s keys failed verification. Sending is blocked in this chat.' }));
  let safetyEl = null;
  if (c.type === 'dm') {
    const other = S.users.get(c.members.find((m) => m !== S.me.id));
    if (other) {
      safetyEl = h('div', { class: 'safety', text: 'SAFETY CODE …' });
      Z.safetyCode(S.me, other).then((code) => { safetyEl.textContent = `SAFETY CODE ${code} — compare with ${other.name} to be sure no one is in the middle`; });
    }
  }

  const stream = h('div', { class: 'stream', id: 'stream' });
  const msgs = [...S.msgs.get(c.id).values()].sort((a, b) => a.createdAt - b.createdAt);
  if (!msgs.length) stream.append(h('div', { class: 'empty', id: 'empty', text: c.type === 'group' ? 'No messages in RAM. Say something — it self-destructs in 10 minutes.' : 'No messages in RAM. DMs self-destruct 10 minutes after they are read.' }));
  for (const m of msgs) stream.append(messageEl(m));

  main.replaceChildren(head, ...notes, safetyEl || '', stream, composer(c, badMembers.length > 0));
  stream.scrollTop = stream.scrollHeight;
  ackVisible();
}

function messageEl(m) {
  const sender = S.users.get(m.senderId);
  const color = colorOf(sender);
  if (m.error) {
    return h('div', { class: 'msg sys', id: `m-${m.id}` }, h('div', { class: 'body danger', text: `⚠ ${m.error}` }), h('span', { class: 'ttl', text: ttlText(m) }));
  }
  let fileEl = null;
  if (m.file) {
    fileEl = /^image\/(png|jpe?g|gif|webp)$/.test(m.file.mime)
      ? h('img', { src: m.file.url, alt: m.file.name })
      : h('a', { class: 'file', href: m.file.url, download: m.file.name, text: `📎 ${m.file.name} (${Math.ceil(m.file.size / 1024)} KB)` });
  }
  return h('div', { class: 'msg', id: `m-${m.id}`, '--c': color },
    h('div', { class: 'body' }, h('span', { class: 'who', text: `<${sender?.name || '?'}>` }), m.text || '', fileEl),
    h('span', { class: 'ttl', text: ttlText(m) }));
}

function appendMessage(m) {
  const stream = $('#stream');
  if (!stream) return;
  $('#empty')?.remove();
  const nearBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 120;
  stream.append(messageEl(m));
  if (nearBottom || m.senderId === S.me.id) stream.scrollTop = stream.scrollHeight;
}

function composer(c, blocked) {
  const color = colorOf(S.me);
  const ta = h('textarea', { rows: '1', placeholder: blocked ? 'sending blocked: key check failed' : 'type a message or paste emoji 🚀 … (RAM-only)', disabled: blocked || undefined, maxlength: '8000' });
  const chip = h('div', { class: 'attach-chip hidden' });
  const fileIn = h('input', { type: 'file', class: 'hidden' });
  const pop = h('div', { class: 'emoji-pop hidden' }, EMOJI.map((e) => h('button', {
    type: 'button', text: e,
    onclick: () => { const p = ta.selectionStart ?? ta.value.length; ta.value = ta.value.slice(0, p) + e + ta.value.slice(ta.selectionEnd ?? p); ta.focus(); ta.selectionStart = ta.selectionEnd = p + e.length; },
  })));
  S.pendingFile = null;

  fileIn.onchange = () => {
    const f = fileIn.files[0];
    fileIn.value = '';
    if (!f) return;
    if (f.size > MAX_FILE) return toast('Files up to 10 MB.');
    S.pendingFile = f;
    chip.textContent = `📎 ${f.name} (${Math.ceil(f.size / 1024)} KB) — tap here to remove`;
    chip.classList.remove('hidden');
  };
  chip.onclick = () => { S.pendingFile = null; chip.classList.add('hidden'); };

  const send = async () => {
    const text = ta.value.trim();
    if ((!text && !S.pendingFile) || blocked) return;
    const members = c.members.map((id) => S.users.get(id)).filter(Boolean);
    if (members.some((u) => S.badUsers.has(u.id))) return toast('Blocked: a member failed the key check.');
    const payload = { text, ts: Date.now() };
    try {
      if (S.pendingFile) {
        const f = S.pendingFile;
        payload.file = { name: f.name, mime: f.type || 'application/octet-stream', data: Z.b64u.enc(await f.arrayBuffer()) };
      }
      ta.value = ''; ta.style.height = '';
      S.pendingFile = null; chip.classList.add('hidden');
      const env = await Z.sealMessage(S.identity, c.id, members, payload);
      await emit('send', { convId: c.id, env });
    } catch (e) {
      toast(e.message === 'OFFLINE' ? 'Offline — not sent.' : `Not sent: ${errText(e)}`);
      if (!ta.value) ta.value = text;
    }
  };

  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  ta.addEventListener('input', () => { ta.style.height = ''; ta.style.height = `${Math.min(ta.scrollHeight, 140)}px`; });

  return h('div', { style: { position: 'relative' } },
    pop, chip,
    h('div', { class: 'composer', '--c': color },
      h('span', { class: 'prompt', text: '>' }), ta, fileIn,
      h('button', { class: 'icon-btn', type: 'button', title: 'Emoji', text: '☺', onclick: () => pop.classList.toggle('hidden') }),
      h('button', { class: 'icon-btn', type: 'button', title: 'Attach (encrypted, max 10 MB)', text: '📎', onclick: () => fileIn.click() }),
      h('button', { class: 'btn', type: 'button', text: 'Send', onclick: send })));
}

// ---------------------------------------------------------------------------
// modals

function modal(title, ...kids) {
  const back = h('div', { class: 'modal-back' });
  const close = () => back.remove();
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  back.append(h('div', { class: 'modal' },
    h('button', { class: 'icon-btn close', text: '✕', onclick: close }),
    h('h3', { text: title }), ...kids));
  document.body.append(back);
  return { el: back, close };
}

async function qrEl(text) {
  const box = h('div', { class: 'qr' });
  try {
    const res = await fetch(`${BASE}/api/qr`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    const svg = new DOMParser().parseFromString(await res.text(), 'image/svg+xml').documentElement;
    if (svg.nodeName === 'svg') box.append(document.importNode(svg, true));
  } catch { box.textContent = 'QR unavailable'; }
  return box;
}

function shareRow(url, title) {
  return h('div', { class: 'row' },
    h('button', { class: 'btn', text: 'Copy link', onclick: async () => { await navigator.clipboard.writeText(url).catch(() => {}); toast('Copied'); } }),
    navigator.share ? h('button', { class: 'btn ghost', text: 'Share…', onclick: () => navigator.share({ title, url }).catch(() => {}) }) : null);
}

function funnelWarning() {
  if (!S.me.owner || !S.funnel || S.funnel.ok) return null;
  return h('p', { class: 'warn small', text: `Public address not running, so this link only works on this PC. ${S.funnel.help || ''}` });
}

function openInvite(tab) {
  const body = h('div');
  const tabs = h('div', { class: 'tabs' });
  const show = (which) => {
    tabs.replaceChildren(
      h('button', { class: which === 'dm' ? 'on' : '', text: 'DM LINK', onclick: () => show('dm') }),
      h('button', { class: which === 'group' ? 'on' : '', text: 'NEW GROUP (QR)', onclick: () => show('group') }));
    body.replaceChildren(which === 'dm' ? dmInviteForm() : groupForm(m));
  };
  const m = modal('INVITE', tabs, body);
  show(tab);
}

function dmInviteForm() {
  const slug = h('input', { class: 'field', maxlength: '40', placeholder: 'optional, e.g. for-alex' });
  const uses = h('select', { class: 'field' }, [1, 5, 25].map((n) => h('option', { value: String(n), text: n === 1 ? '1 person (recommended)' : `${n} people` })));
  const out = h('div');
  const err = h('div', { class: 'err' });
  const list = h('div');
  const refresh = async () => {
    try {
      const { invites } = await emit('dm-invite-list', {});
      list.replaceChildren(invites.length ? h('label', { class: 'lbl', text: 'Open links' }) : '', ...invites.map((i) =>
        h('div', { class: 'user-row' },
          h('span', { class: 'n', text: `/j/${i.slug}` }),
          h('span', { class: 'dim small', text: `${i.uses}/${i.maxUses} used` }),
          h('button', { class: 'icon-btn', text: 'revoke', onclick: async () => { await emit('dm-invite-revoke', { slug: i.slug }).catch(() => {}); refresh(); } }))));
    } catch { /* offline */ }
  };
  const go = h('button', { class: 'btn big', text: 'Create DM link', onclick: async () => {
    err.textContent = '';
    try {
      const r = await emit('dm-invite', { slug: slug.value, maxUses: Number(uses.value) });
      out.replaceChildren(
        h('label', { class: 'lbl', text: 'Send this link to the person' }),
        h('div', { class: 'link-box', text: r.url }), shareRow(r.url, 'Zephir invite'),
        h('p', { class: 'dim small', text: 'Works for 7 days. Anyone with the link can use it, so send it privately. When they join, a DM with you opens.' }));
      refresh();
    } catch (e) { err.textContent = errText(e); }
  } });
  refresh();
  return h('div', {},
    h('p', { class: 'mid small', text: 'A private 1-to-1 chat. They tap the link, install or open Zephir, pick a name, and you are connected.' }),
    funnelWarning(),
    h('label', { class: 'lbl', text: 'Link name' }), slug,
    h('label', { class: 'lbl', text: 'Can be used by' }), uses,
    h('div', { style: { marginTop: '14px' } }, go), err, out, list);
}

function groupForm(m) {
  const name = h('input', { class: 'field', maxlength: '32', placeholder: 'e.g. night-shift' });
  const err = h('div', { class: 'err' });
  const go = h('button', { class: 'btn big', text: 'Create group', onclick: async () => {
    err.textContent = '';
    try {
      const r = await emit('group-create', { name: name.value });
      m.close();
      openConv(r.convId);
      showGroupQr(S.convs.get(r.convId), r.url);
    } catch (e) { err.textContent = errText(e); }
  } });
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') go.click(); });
  setTimeout(() => name.focus(), 0);
  return h('div', {},
    h('p', { class: 'mid small', text: 'A permanent group. Show its QR code — anyone who scans it joins for good (until they leave). Messages still vanish 10 minutes after sending.' }),
    h('label', { class: 'lbl', text: 'Group name' }), name,
    h('div', { style: { marginTop: '14px' } }, go), err);
}

async function showGroupQr(c, knownUrl) {
  if (!c) return;
  let url = knownUrl;
  if (!url) {
    try { url = (await emit('group-link', { convId: c.id })).url; } catch (e) { return toast(errText(e)); }
  }
  const canRotate = c.createdBy === S.me.id || S.me.owner;
  const qrBox = h('div', {}, await qrEl(url));
  const linkBox = h('div', { class: 'link-box', text: url });
  const share = h('div', {}, shareRow(url, `Join #${c.name} on Zephir`));
  modal(`#${c.name} — SCAN TO JOIN`,
    funnelWarning(),
    qrBox, linkBox, share,
    h('p', { class: 'dim small', text: 'Anyone with this QR or link can join. If it leaks, make a new one — the old one stops working.' }),
    canRotate ? h('div', { class: 'row' }, h('button', { class: 'btn danger', text: 'New QR (old one stops working)', onclick: async () => {
      try {
        const r = await emit('group-rotate', { convId: c.id });
        qrBox.replaceChildren(await qrEl(r.url));
        linkBox.textContent = r.url;
        share.replaceChildren(shareRow(r.url, `Join #${c.name} on Zephir`));
      } catch (e) { toast(errText(e)); }
    } })) : null);
}

function showMembers(c) {
  const rows = c.members.map((id) => S.users.get(id)).filter(Boolean).map((u) => h('div', { class: 'user-row' },
    h('span', { class: 'swatch', style: { width: '10px', height: '10px', background: colorOf(u) } }),
    h('span', { class: 'n', style: { color: colorOf(u) }, text: `${u.name}${u.id === S.me.id ? ' (you)' : ''}${u.owner ? ' ★' : ''}` }),
    S.badUsers.has(u.id) ? h('span', { class: 'danger small', text: 'KEY FAIL' }) : null,
    u.id !== S.me.id ? h('button', { class: 'icon-btn', text: 'DM', onclick: async () => {
      try { const r = await emit('dm-open', { userId: u.id }); m.close(); openConv(r.convId); } catch (e) { toast(errText(e)); }
    } }) : null));
  const m = modal(`#${c.name} — ${c.members.length} MEMBERS`, ...rows);
}

async function leaveConv(c) {
  const q = c.type === 'group' ? `Leave #${c.name}? You will need the QR again to come back.` : 'End this DM? It disappears for both of you.';
  if (!confirm(q)) return;
  try {
    await emit('leave', { convId: c.id });
    for (const id of [...(S.msgs.get(c.id)?.keys() || [])]) dropMessage(c.id, id);
    S.convs.delete(c.id); S.msgs.delete(c.id);
    S.active = null; renderSide(); renderChat();
  } catch (e) { toast(errText(e)); }
}

function openSettings() {
  let color = colorOf(S.me);
  const name = h('input', { class: 'field', maxlength: '32', value: S.me.name });
  const preview = h('div', { class: 'preview-line' });
  const custom = h('input', { type: 'color', value: color.toLowerCase(), title: 'Custom colour' });
  const sw = h('div', { class: 'swatches' });
  const err = h('div', { class: 'err' });
  const paint = () => {
    preview.style.setProperty('--c', color);
    preview.textContent = `<${name.value || S.me.name}> this is how your messages look 🚀`;
    sw.replaceChildren(...COLOR_PRESETS.map(([n, hex]) => h('button', {
      title: n, class: hex === color ? 'on' : '', style: { background: hex }, onclick: () => { color = hex; paint(); },
    })), custom);
  };
  custom.addEventListener('input', () => {
    const v = custom.value.toUpperCase();
    if (validColor(v)) { color = v; err.textContent = ''; } else err.textContent = ERRORS.BAD_COLOR;
    paint();
  });
  name.addEventListener('input', paint);
  paint();
  const m = modal('SETTINGS',
    h('label', { class: 'lbl', text: 'Name' }), name,
    h('label', { class: 'lbl', text: 'Your text colour' }), sw, preview, err,
    h('div', { class: 'row' }, h('button', { class: 'btn', text: 'Save', onclick: async () => {
      try { const r = await emit('profile', { name: name.value, color }); S.me = r.me; renderSide(); if (S.active) renderChat(); m.close(); }
      catch (e) { err.textContent = errText(e); }
    } })),
    h('label', { class: 'lbl', text: 'This device' }),
    h('p', { class: 'dim small', text: `Key ID ${S.me.id.slice(0, 16).toUpperCase()}… Your private keys stay on this device. Messages are never saved on it.` }),
    h('div', { class: 'row' }, h('button', { class: 'btn danger', text: 'Forget this device', onclick: async () => {
      if (!confirm('Delete this device’s keys? You will need a new invite to come back.')) return;
      await Z.forgetIdentity(); location.href = `${BASE}/`;
    } })));
}

async function openAdmin() {
  const body = h('div', {}, h('p', { class: 'dim', text: 'loading…' }));
  modal('SERVER', body);
  const load = async () => {
    try {
      const r = await emit('admin-users', {});
      S.funnel = r.funnel;
      body.replaceChildren(
        h('label', { class: 'lbl', text: 'Public address (Tailscale Funnel)' }),
        r.funnel.ok
          ? h('div', { class: 'link-box', text: r.funnel.url })
          : h('div', {}, h('p', { class: 'warn small', text: r.funnel.help || r.funnel.error }),
            h('button', { class: 'btn', text: 'Retry', onclick: async () => { body.replaceChildren(h('p', { class: 'dim', text: 'starting Funnel…' })); await emit('admin-funnel-retry', {}).catch(() => {}); load(); } })),
        h('label', { class: 'lbl', text: 'In RAM right now' }),
        h('p', { class: 'small', text: `${r.stats.messages} encrypted message(s), ${(r.stats.bytes / 1024).toFixed(1)} KB. Nothing on disk.` }),
        h('label', { class: 'lbl', text: `People (${r.users.length})` }),
        ...r.users.map((u) => h('div', { class: 'user-row' },
          h('span', { class: `dot${u.online ? ' on' : ''}` }),
          h('span', { class: 'n', style: { color: colorOf(u) }, text: `${u.name}${u.owner ? ' ★ owner' : ''}` }),
          u.owner ? null : h('button', { class: 'icon-btn', text: 'remove', onclick: async () => {
            if (!confirm(`Remove ${u.name}? Their device is cut off and must be invited again.`)) return;
            await emit('admin-remove', { userId: u.id }).catch((e) => toast(errText(e)));
            load();
          } }))));
    } catch (e) { body.replaceChildren(h('p', { class: 'danger', text: errText(e) })); }
  };
  load();
}

main();
