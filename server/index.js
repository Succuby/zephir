// Zephir server entry point.
//
// Two listeners, both on 127.0.0.1 only:
//   public port (default 18842, or the next free one) - what Tailscale Funnel exposes to invitees
//   owner  port (default 18841) - this PC only; the owner's own chat + setup
//
// Messages live only in RAM (see ephemeral.js) and are end-to-end encrypted
// in the browser; the server stores and forwards opaque envelopes.

import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { Server as IOServer } from 'socket.io';
import { authMessage, Challenges, verifySig } from './auth.js';
import { EphemeralStore } from './ephemeral.js';
import { funnelAlive, startFunnel, stopFunnel } from './funnel.js';
import { cleanSlug, State } from './state.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(here, '..');
const PUBLIC_DIR = path.join(APP_ROOT, 'public');
const MAX_ENVELOPE = 14 * 1024 * 1024;
const DEFAULT_PUBLIC_PORT = 18842;
const FP_LEN = 32; // hex chars of the fingerprint carried in invite links

export function defaultDataDir() {
  if (process.env.ZEPHIR_DATA_DIR) return process.env.ZEPHIR_DATA_DIR;
  if (process.platform === 'win32') return path.join(process.env.APPDATA || os.homedir(), 'Zephir');
  return path.join(os.homedir(), '.zephir');
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
}

/** Another program may already hold the port: move on instead of crashing. */
async function listenOnFree(server, ports, host) {
  for (const port of ports) {
    try { await listen(server, port, host); return; } catch (e) {
      if (e.code !== 'EADDRINUSE' && e.code !== 'EACCES') throw e;
    }
  }
  await listen(server, 0, host);
}

class RateLimiter {
  constructor(perMinute) { this.per = perMinute; this.map = new Map(); }
  hit(key) {
    const now = Date.now();
    const b = this.map.get(key) || { n: 0, reset: now + 60_000 };
    if (now > b.reset) { b.n = 0; b.reset = now + 60_000; }
    b.n += 1;
    this.map.set(key, b);
    if (this.map.size > 50_000) this.map.clear();
    return b.n <= this.per;
  }
}

function clientKey(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}

export async function createZephir({
  dataDir = defaultDataDir(),
  publicPort = null, // null = last used, else the default, else any free one
  ownerPort = 18841,
  host = '127.0.0.1',
  funnel = true,
  ttlMs,
  unreadDmMaxMs,
  log = console.log,
  controlToken = null, // lets the Windows launcher ask for a clean, RAM-wiping shutdown
  onShutdown = null,
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const configFile = path.join(dataDir, 'config.json');
  const config = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {};
  const saveConfig = () => fs.writeFileSync(configFile, JSON.stringify(config, null, 1));

  const state = new State(path.join(dataDir, 'state.json'));
  const challenges = new Challenges();
  const joinLimiter = new RateLimiter(20);
  const peekLimiter = new RateLimiter(60);
  const qrLimiter = new RateLimiter(60);
  const apkPath = path.join(APP_ROOT, 'Zephir.apk');

  let funnelInfo = { ok: false, error: 'STARTING', help: 'Starting Tailscale Funnel…' };
  const publicUrl = () => (funnelInfo.ok ? funnelInfo.url : `http://127.0.0.1:${publicServer.address()?.port}`);

  let io; // set below
  const store = new EphemeralStore({
    ttlMs,
    unreadDmMaxMs,
    onExpire: ({ id, convId }) => io?.to(`c:${convId}`).emit('gone', { id, convId }),
  });
  store.start();
  const pruneTimer = setInterval(() => state.pruneInvites(), 60_000);
  pruneTimer.unref();

  // ---- HTTP --------------------------------------------------------------

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '16kb' }));

  const isOwnerReq = (req) => req.socket.localPort === ownerServer.address()?.port;

  app.get('/api/info', (req, res) => {
    res.json({
      publicUrl: publicUrl(),
      ownerPort: isOwnerReq(req),
      hasOwner: !!state.owner(),
      apk: fs.existsSync(apkPath),
    });
  });

  app.get('/api/challenge', (req, res) => {
    try { res.json({ nonce: challenges.issue() }); } catch { res.status(503).json({ error: 'BUSY' }); }
  });

  /** What does this invite lead to? Lets the join page say "X invited you". */
  app.post('/api/invite/peek', (req, res) => {
    if (!peekLimiter.hit(clientKey(req))) return res.status(429).json({ error: 'SLOW_DOWN' });
    const { kind, id, token } = req.body || {};
    if (kind === 'dm') {
      const r = state.checkDmInvite(id, token);
      if (!r.ok) return res.status(404).json({ error: r.reason });
      return res.json({ kind, name: r.inviter.name, by: state.publicUser(r.inviter) });
    }
    if (kind === 'group') {
      const c = state.checkGroupToken(id, token);
      if (!c) return res.status(404).json({ error: 'UNKNOWN_INVITE' });
      return res.json({ kind, name: c.name, members: c.members.length });
    }
    res.status(400).json({ error: 'BAD_REQUEST' });
  });

  /** Proves the caller holds the private key for signPub. */
  function provesKey(body) {
    const { signPub, nonce, sig } = body || {};
    if (typeof nonce !== 'string' || !challenges.consume(nonce)) return false;
    return verifySig(signPub, authMessage(nonce), sig);
  }

  app.post('/api/join', (req, res) => {
    if (!joinLimiter.hit(clientKey(req))) return res.status(429).json({ error: 'SLOW_DOWN' });
    const b = req.body || {};
    if (!provesKey(b)) return res.status(401).json({ error: 'BAD_SIGNATURE' });
    try {
      if (b.kind === 'dm') {
        const r = state.checkDmInvite(b.id, b.token);
        if (!r.ok) return res.status(404).json({ error: r.reason });
        const user = state.upsertUser({ name: b.name, signPub: b.signPub, encPub: b.encPub });
        if (user.id === r.inviter.id) return res.status(400).json({ error: 'OWN_INVITE' });
        state.useDmInvite(r.invite.slug);
        const conv = state.openDm(r.inviter.id, user.id);
        announceConv(conv);
        log(`[zephir] ${user.name} joined via DM link`);
        return res.json({ userId: user.id, convId: conv.id });
      }
      if (b.kind === 'group') {
        const c = state.checkGroupToken(b.id, b.token);
        if (!c) return res.status(404).json({ error: 'UNKNOWN_INVITE' });
        const user = state.upsertUser({ name: b.name, signPub: b.signPub, encPub: b.encPub });
        state.joinGroup(c.id, user.id);
        announceConv(c);
        log(`[zephir] ${user.name} joined group ${c.name}`);
        return res.json({ userId: user.id, convId: c.id });
      }
      res.status(400).json({ error: 'BAD_REQUEST' });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.post('/api/owner/setup', (req, res) => {
    if (!isOwnerReq(req)) return res.status(404).end();
    if (state.owner()) return res.status(409).json({ error: 'OWNER_EXISTS' });
    const b = req.body || {};
    if (!provesKey(b)) return res.status(401).json({ error: 'BAD_SIGNATURE' });
    try {
      const user = state.upsertUser({ name: b.name, signPub: b.signPub, encPub: b.encPub, owner: true });
      log(`[zephir] owner set up: ${user.name}`);
      res.json({ userId: user.id });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.post('/api/owner/shutdown', (req, res) => {
    if (!isOwnerReq(req) || !controlToken || !onShutdown) return res.status(404).end();
    const given = String(req.headers['x-zephir-control'] || '');
    if (given.length !== controlToken.length ||
        !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(controlToken))) return res.status(404).end();
    res.json({ ok: true });
    setTimeout(onShutdown, 50);
  });

  app.post('/api/qr', async (req, res) => {
    if (!qrLimiter.hit(clientKey(req))) return res.status(429).end();
    const text = String(req.body?.text || '');
    if (!text || text.length > 600) return res.status(400).end();
    const svg = await QRCode.toString(text, {
      type: 'svg', errorCorrectionLevel: 'M', margin: 2,
      color: { dark: '#000000', light: '#00FF66' }, // dark modules on light: every scanner reads it
    });
    res.type('image/svg+xml').send(svg);
  });

  app.get('/Zephir.apk', (req, res) => {
    if (!fs.existsSync(apkPath)) return res.status(404).send('The Android app is not bundled with this server.');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.download(apkPath, 'Zephir.apk');
  });

  // Android App Links are not used (every server has its own host); the app
  // opens invite links through its zephir:// scheme instead.

  // Behind a shared Funnel port Zephir lives under a path (e.g. /zephir), which
  // Tailscale strips before the request gets here. Tell the page about it.
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const sendIndex = (req, res) => {
    const viaFunnel = !isOwnerReq(req) && funnelInfo.ok && !!req.headers['x-forwarded-host'];
    res.type('html').send(indexHtml.replaceAll('%BASE%', viaFunnel ? funnelInfo.path : ''));
  };
  app.get(['/', '/index.html', '/j/:slug', '/g/:id'], sendIndex);
  app.use(express.static(PUBLIC_DIR, { index: false, etag: false, lastModified: false }));
  app.use('/api', (req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
  app.use((req, res) => res.status(404).send('Not found'));

  const publicServer = http.createServer(app);
  const ownerServer = http.createServer(app);

  // ---- Socket.IO ---------------------------------------------------------

  const allowedOrigin = (origin, port) => {
    if (!origin) return true; // native WebView / same-origin fetches without Origin
    if (origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`) return true;
    return funnelInfo.ok && origin === funnelInfo.origin;
  };

  io = new IOServer({
    maxHttpBufferSize: MAX_ENVELOPE + 64 * 1024,
    serveClient: true,
    allowRequest: (req, cb) => cb(null, allowedOrigin(req.headers.origin, req.socket.localPort)),
  });
  io.attach(publicServer);
  io.attach(ownerServer);

  io.use((socket, next) => {
    const { userId, nonce, sig } = socket.handshake.auth || {};
    const user = state.users[userId];
    if (!user || user.removed || typeof nonce !== 'string' || !challenges.consume(nonce) ||
        !verifySig(user.signPub, authMessage(nonce), sig)) {
      return next(new Error('UNAUTHORIZED'));
    }
    socket.data.userId = user.id;
    socket.data.isOwnerPort = socket.request.socket.localPort === ownerServer.address()?.port;
    next();
  });

  /** Users visible to `userId`: everyone sharing a conversation with them. */
  function knownUsers(userId) {
    const ids = new Set([userId]);
    for (const c of state.convsFor(userId)) c.members.forEach((m) => ids.add(m));
    return [...ids].map((id) => state.users[id]).filter(Boolean).map((u) => state.publicUser(u));
  }

  function wireMsg(m) {
    return {
      id: m.id, convId: m.convId, senderId: m.senderId, env: m.envelope,
      createdAt: m.createdAt, readAt: m.readAt, expiresAt: m.expiresAt, hardExpiresAt: m.hardExpiresAt,
    };
  }

  /** Tell every member about a conversation (new member, new conversation). */
  function announceConv(conv) {
    for (const m of conv.members) io.in(`u:${m}`).socketsJoin(`c:${conv.id}`);
    const users = conv.members.map((id) => state.publicUser(state.users[id]));
    io.to(`c:${conv.id}`).emit('conv', { conv: state.publicConv(conv), users });
  }

  function inviteUrl(kind, id, token, fp) {
    return `${publicUrl()}/${kind === 'dm' ? 'j' : 'g'}/${encodeURIComponent(id)}#${token}.${fp.slice(0, FP_LEN)}`;
  }

  io.on('connection', (socket) => {
    const me = () => state.users[socket.data.userId];
    const uid = socket.data.userId;
    socket.join(`u:${uid}`);
    for (const c of state.convsFor(uid)) socket.join(`c:${c.id}`);

    const memberOf = (convId) => {
      const c = state.convs[convId];
      return c && c.members.includes(uid) ? c : null;
    };
    const safe = (fn) => async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        if (!me() || me().removed) throw new Error('UNAUTHORIZED');
        reply({ ok: true, ...(await fn(payload || {})) });
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    };

    socket.emit('hello', {
      me: state.publicUser(me()),
      users: knownUsers(uid),
      convs: state.convsFor(uid).map((c) => state.publicConv(c)),
      messages: state.convsFor(uid).flatMap((c) => store.listForConversation(c.id)).map(wireMsg),
      invites: state.invitesBy(uid),
      publicUrl: publicUrl(),
      funnel: me().owner ? funnelInfo : undefined,
      ttlMs: store.ttlMs,
    });

    socket.on('send', safe(({ convId, env }) => {
      const c = memberOf(convId);
      if (!c) throw new Error('NOT_MEMBER');
      const buf = Buffer.isBuffer(env) ? env : env instanceof ArrayBuffer ? Buffer.from(env) : null;
      if (!buf || buf.length === 0 || buf.length > MAX_ENVELOPE) throw new Error('BAD_MESSAGE');
      const m = store.add({ convId, convType: c.type, senderId: uid, envelope: buf });
      io.to(`c:${convId}`).emit('msg', wireMsg(m));
      return { id: m.id };
    }));

    socket.on('read', safe(({ ids }) => {
      if (!Array.isArray(ids)) throw new Error('BAD_REQUEST');
      for (const id of ids.slice(0, 500)) {
        const m = store.get(id);
        if (!m || !memberOf(m.convId)) continue;
        const v = store.markRead(id, uid);
        if (v) io.to(`c:${v.convId}`).emit('timer', { id, convId: v.convId, readAt: v.readAt, expiresAt: v.expiresAt });
      }
      return {};
    }));

    socket.on('profile', safe(({ name, color }) => {
      const u = state.setProfile(uid, { name, color });
      const pub = state.publicUser(u);
      socket.emit('user', pub);
      for (const c of state.convsFor(uid)) io.to(`c:${c.id}`).emit('user', pub);
      return { me: pub };
    }));

    socket.on('dm-invite', safe(({ slug, maxUses }) => {
      const { invite, token } = state.createDmInvite(uid, { slug, maxUses });
      return { url: inviteUrl('dm', invite.slug, token, uid), invite: { slug: invite.slug, maxUses: invite.maxUses, uses: 0, expiresAt: invite.expiresAt } };
    }));

    socket.on('dm-invite-revoke', safe(({ slug }) => ({ revoked: state.revokeInvite(cleanSlug(slug), uid) })));
    socket.on('dm-invite-list', safe(() => ({ invites: state.invitesBy(uid) })));

    socket.on('group-create', safe(({ name }) => {
      const { conv, token } = state.createGroup(uid, name);
      announceConv(conv);
      return { convId: conv.id, url: inviteUrl('group', conv.id, token, uid) };
    }));

    socket.on('group-link', safe(({ convId }) => {
      const c = memberOf(convId);
      if (!c || c.type !== 'group') throw new Error('NOT_MEMBER');
      return { url: inviteUrl('group', c.id, c.token, uid) };
    }));

    socket.on('group-rotate', safe(({ convId }) => {
      const token = state.rotateGroupToken(convId, uid);
      return { url: inviteUrl('group', convId, token, uid) };
    }));

    socket.on('dm-open', safe(({ userId }) => {
      const other = state.users[userId];
      if (!other || other.removed) throw new Error('NO_USER');
      const shares = state.convsFor(uid).some((c) => c.members.includes(userId));
      if (!shares) throw new Error('NOT_CONNECTED');
      const conv = state.openDm(uid, userId);
      announceConv(conv);
      return { convId: conv.id };
    }));

    socket.on('leave', safe(({ convId }) => {
      const c = state.leaveConv(convId, uid);
      if (!c) throw new Error('NOT_MEMBER');
      io.in(`u:${uid}`).socketsLeave(`c:${convId}`);
      if (!state.convs[convId]) {
        store.shredConversation(convId);
        io.to(`c:${convId}`).emit('conv-gone', { convId });
        io.in(`c:${convId}`).socketsLeave(`c:${convId}`);
      } else {
        announceConv(state.convs[convId]);
      }
      return {};
    }));

    // ---- owner only ----
    const ownerOnly = (fn) => safe((p) => {
      if (!me().owner || !socket.data.isOwnerPort) throw new Error('FORBIDDEN');
      return fn(p);
    });

    socket.on('admin-users', ownerOnly(() => ({
      users: Object.values(state.users).filter((u) => !u.removed).map((u) => ({
        ...state.publicUser(u),
        online: (io.sockets.adapter.rooms.get(`u:${u.id}`)?.size || 0) > 0,
        createdAt: u.createdAt,
      })),
      funnel: funnelInfo,
      stats: { messages: store.messages.size, bytes: store.bytes },
    })));

    socket.on('admin-remove', ownerOnly(({ userId }) => {
      const touched = state.convsFor(userId);
      if (!state.removeUser(userId)) throw new Error('CANNOT_REMOVE');
      io.in(`u:${userId}`).disconnectSockets(true);
      for (const c of touched) {
        if (state.convs[c.id]) announceConv(state.convs[c.id]);
        else { store.shredConversation(c.id); io.to(`c:${c.id}`).emit('conv-gone', { convId: c.id }); }
      }
      return {};
    }));

    socket.on('admin-funnel-retry', ownerOnly(async () => {
      await openFunnel();
      return { funnel: funnelInfo };
    }));
  });

  // ---- start -------------------------------------------------------------

  async function openFunnel() {
    if (!funnel) { funnelInfo = { ok: false, error: 'DISABLED', help: 'Funnel disabled (ZEPHIR_NO_FUNNEL).' }; return; }
    funnelInfo = await startFunnel(publicServer.address().port, { port: config.funnelPort, path: config.funnelPath });
    if (funnelInfo.ok && (config.funnelPort !== funnelInfo.port || (config.funnelPath || '') !== funnelInfo.path)) {
      config.funnelPort = funnelInfo.port;
      config.funnelPath = funnelInfo.path;
      saveConfig();
    }
    log(funnelInfo.ok ? `[zephir] public address: ${funnelInfo.url}` : `[zephir] funnel: ${funnelInfo.error} - ${funnelInfo.help}`);
  }

  try { await listen(ownerServer, ownerPort, host); } catch (e) {
    if (e.code === 'EADDRINUSE') throw new Error(`Port ${ownerPort} is used by another program on this PC (or Zephir is already running). Close it and start Zephir again.`);
    throw e;
  }
  if (publicPort !== null) await listen(publicServer, publicPort, host);
  else {
    // v0.1.0 always used 18840; keep it where a Funnel link already points there.
    const first = config.publicPort || (config.funnelPort ? 18840 : DEFAULT_PUBLIC_PORT);
    await listenOnFree(publicServer, [first, ...Array.from({ length: 8 }, (_, i) => DEFAULT_PUBLIC_PORT + i)], host);
    if (config.publicPort !== publicServer.address().port) { config.publicPort = publicServer.address().port; saveConfig(); }
  }
  log(`[zephir] owner page: http://127.0.0.1:${ownerServer.address().port}`);
  await openFunnel();

  // Put the public address back if Tailscale was not ready yet, or if an app
  // sharing the port switched it off.
  let checking = false;
  const funnelTimer = setInterval(async () => {
    if (checking || !funnel || funnelInfo.error === 'FUNNEL_REFUSED') return;
    checking = true;
    try { if (!funnelInfo.ok || !(await funnelAlive(funnelInfo))) await openFunnel(); } finally { checking = false; }
  }, 60_000);
  funnelTimer.unref();

  async function close({ wipe = true } = {}) {
    clearInterval(pruneTimer);
    clearInterval(funnelTimer);
    if (wipe) store.stopAndWipe();
    state.saveNow();
    io.close();
    await Promise.all([publicServer, ownerServer].map((s) => new Promise((r) => s.close(() => r()))));
  }

  return {
    state, store, io, close, stopFunnel: () => stopFunnel(funnelInfo),
    publicPort: publicServer.address().port,
    ownerPort: ownerServer.address().port,
    get funnel() { return funnelInfo; },
  };
}

// ---- run directly ---------------------------------------------------------

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let z;
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    console.log('[zephir] shutting down - wiping all messages from RAM');
    await z?.close({ wipe: true });
    process.exit(0);
  };
  createZephir({
    publicPort: Number(process.env.ZEPHIR_PUBLIC_PORT) || null,
    ownerPort: Number(process.env.ZEPHIR_OWNER_PORT) || 18841,
    funnel: process.env.ZEPHIR_NO_FUNNEL !== '1',
    controlToken: process.env.ZEPHIR_CONTROL_TOKEN || null,
    onShutdown: shutdown,
  }).then((r) => { z = r; }, (e) => { console.error(e.message); process.exit(1); });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
}
