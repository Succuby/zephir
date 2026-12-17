// Zephir account state: users, conversations, invites.
//
// This is the ONLY thing Zephir writes to disk. It holds no message content:
// names, public keys, text colours, who is in which conversation, and invite
// records (stored as hashes of their secret tokens).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
export const DEFAULT_COLOR = '#00FF66';
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const DM_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function sha256hex(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

export function randomToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** Same check as the client: valid hex and not so dark it vanishes on #000000. */
export function validColor(hex) {
  if (typeof hex !== 'string' || !HEX_COLOR_RE.test(hex)) return false;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b >= 45;
}

export function cleanName(name) {
  if (typeof name !== 'string') return '';
  // Keep emoji and letters, drop control characters, collapse whitespace.
  return name.replace(/[\u0000-\u001F\u007F<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 32);
}

export function cleanSlug(slug) {
  if (typeof slug !== 'string') return '';
  return slug.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

/** userId is derived from the public keys, so it cannot be claimed by someone else. */
export function fingerprint(signPub, encPub) {
  return sha256hex(`${signPub}.${encPub}`);
}

function timingEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export class State {
  constructor(file, { now = () => Date.now() } = {}) {
    this.file = file;
    this.now = now;
    this.data = { version: 1, users: {}, convs: {}, invites: {} };
    if (file && fs.existsSync(file)) {
      const loaded = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.data = { ...this.data, ...loaded };
    }
    this.saveTimer = null;
  }

  save() {
    if (!this.file) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveNow(), 50);
  }

  saveNow() {
    if (!this.file) return;
    clearTimeout(this.saveTimer);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    fs.renameSync(tmp, this.file);
  }

  // ---- users -------------------------------------------------------------

  get users() { return this.data.users; }
  get convs() { return this.data.convs; }

  owner() {
    return Object.values(this.users).find((u) => u.owner) || null;
  }

  validKeys(signPub, encPub) {
    return typeof signPub === 'string' && typeof encPub === 'string' &&
      B64URL_RE.test(signPub) && B64URL_RE.test(encPub) &&
      signPub.length >= 80 && signPub.length <= 100 &&
      encPub.length >= 80 && encPub.length <= 100;
  }

  /** Create the user for these keys, or return the existing one. */
  upsertUser({ name, signPub, encPub, owner = false }) {
    if (!this.validKeys(signPub, encPub)) throw new Error('BAD_KEYS');
    const id = fingerprint(signPub, encPub);
    const existing = this.users[id];
    if (existing) {
      if (existing.removed) throw new Error('REMOVED');
      return existing;
    }
    const clean = cleanName(name);
    if (!clean) throw new Error('NAME_REQUIRED');
    const user = { id, name: clean, signPub, encPub, color: DEFAULT_COLOR, owner, createdAt: this.now() };
    this.users[id] = user;
    this.save();
    return user;
  }

  setProfile(userId, { name, color }) {
    const u = this.users[userId];
    if (!u) throw new Error('NO_USER');
    if (name !== undefined) {
      const clean = cleanName(name);
      if (!clean) throw new Error('NAME_REQUIRED');
      u.name = clean;
    }
    if (color !== undefined) {
      if (!validColor(color)) throw new Error('BAD_COLOR');
      u.color = color.toUpperCase();
    }
    this.save();
    return u;
  }

  publicUser(u) {
    return { id: u.id, name: u.name, color: u.color, signPub: u.signPub, encPub: u.encPub, owner: !!u.owner };
  }

  removeUser(userId) {
    const u = this.users[userId];
    if (!u || u.owner) return false;
    u.removed = true;
    for (const c of Object.values(this.convs)) {
      if (c.members.includes(userId)) c.members = c.members.filter((m) => m !== userId);
    }
    for (const inv of Object.values(this.data.invites)) {
      if (inv.inviterId === userId) delete this.data.invites[inv.slug];
    }
    this.save();
    return true;
  }

  // ---- conversations -----------------------------------------------------

  convsFor(userId) {
    return Object.values(this.convs).filter((c) => c.members.includes(userId));
  }

  dmBetween(a, b) {
    return Object.values(this.convs).find(
      (c) => c.type === 'dm' && c.members.length === 2 && c.members.includes(a) && c.members.includes(b)
    );
  }

  openDm(a, b) {
    if (a === b) throw new Error('SELF_DM');
    const found = this.dmBetween(a, b);
    if (found) return found;
    const conv = { id: crypto.randomUUID(), type: 'dm', members: [a, b], createdAt: this.now() };
    this.convs[conv.id] = conv;
    this.save();
    return conv;
  }

  /** A permanent group. Returns { conv, token } - the token goes in the QR code only. */
  createGroup(creatorId, name) {
    const clean = cleanName(name);
    if (!clean) throw new Error('NAME_REQUIRED');
    const token = randomToken();
    const conv = {
      id: crypto.randomUUID(),
      type: 'group',
      name: clean,
      members: [creatorId],
      createdBy: creatorId,
      // Kept so any member can show the group's QR again. It is an access
      // credential (like a password), not message content.
      token,
      tokenHash: sha256hex(token),
      createdAt: this.now(),
    };
    this.convs[conv.id] = conv;
    this.save();
    return { conv, token };
  }

  /** New QR token for a group; the old QR stops working. */
  rotateGroupToken(groupId, byUserId) {
    const c = this.convs[groupId];
    if (!c || c.type !== 'group') throw new Error('NO_GROUP');
    if (c.createdBy !== byUserId && !this.users[byUserId]?.owner) throw new Error('FORBIDDEN');
    const token = randomToken();
    c.token = token;
    c.tokenHash = sha256hex(token);
    this.save();
    return token;
  }

  checkGroupToken(groupId, token) {
    const c = this.convs[groupId];
    if (!c || c.type !== 'group') return null;
    return timingEqualHex(sha256hex(String(token)), c.tokenHash) ? c : null;
  }

  joinGroup(groupId, userId) {
    const c = this.convs[groupId];
    if (!c.members.includes(userId)) {
      c.members.push(userId);
      this.save();
    }
    return c;
  }

  leaveConv(convId, userId) {
    const c = this.convs[convId];
    if (!c || !c.members.includes(userId)) return null;
    c.members = c.members.filter((m) => m !== userId);
    if (c.members.length === 0 || c.type === 'dm') delete this.convs[convId];
    this.save();
    return c;
  }

  publicConv(c) {
    return {
      id: c.id,
      type: c.type,
      name: c.name || null,
      members: c.members,
      createdBy: c.createdBy || null,
    };
  }

  // ---- DM invite links ---------------------------------------------------

  /** Returns { invite, token }. The token travels in the link's #fragment only. */
  createDmInvite(inviterId, { slug, maxUses = 1 } = {}) {
    let clean = cleanSlug(slug || '');
    if (!clean) clean = randomToken(6).toLowerCase().replace(/[^a-z0-9]/g, 'x');
    if (this.data.invites[clean]) {
      const old = this.data.invites[clean];
      if (old.expiresAt > this.now() && old.uses < old.maxUses) throw new Error('SLUG_TAKEN');
    }
    const uses = Math.min(Math.max(1, Number(maxUses) || 1), 50);
    const token = randomToken();
    const invite = {
      slug: clean,
      inviterId,
      tokenHash: sha256hex(token),
      maxUses: uses,
      uses: 0,
      createdAt: this.now(),
      expiresAt: this.now() + DM_INVITE_TTL_MS,
    };
    this.data.invites[clean] = invite;
    this.save();
    return { invite, token };
  }

  /** Validate a DM invite without using it up. Returns { ok, invite } or { ok:false, reason }. */
  checkDmInvite(slug, token) {
    const inv = this.data.invites[cleanSlug(slug || '')];
    if (!inv) return { ok: false, reason: 'UNKNOWN_INVITE' };
    if (!timingEqualHex(sha256hex(String(token)), inv.tokenHash)) return { ok: false, reason: 'UNKNOWN_INVITE' };
    if (this.now() > inv.expiresAt) return { ok: false, reason: 'EXPIRED' };
    if (inv.uses >= inv.maxUses) return { ok: false, reason: 'USED' };
    const inviter = this.users[inv.inviterId];
    if (!inviter || inviter.removed) return { ok: false, reason: 'UNKNOWN_INVITE' };
    return { ok: true, invite: inv, inviter };
  }

  useDmInvite(slug) {
    const inv = this.data.invites[slug];
    inv.uses += 1;
    if (inv.uses >= inv.maxUses) delete this.data.invites[slug];
    this.save();
  }

  invitesBy(userId) {
    return Object.values(this.data.invites)
      .filter((i) => i.inviterId === userId && i.expiresAt > this.now())
      .map((i) => ({ slug: i.slug, uses: i.uses, maxUses: i.maxUses, expiresAt: i.expiresAt }));
  }

  revokeInvite(slug, userId) {
    const inv = this.data.invites[slug];
    if (!inv || (inv.inviterId !== userId && !this.users[userId]?.owner)) return false;
    delete this.data.invites[slug];
    this.save();
    return true;
  }

  pruneInvites() {
    let changed = false;
    for (const [slug, inv] of Object.entries(this.data.invites)) {
      if (inv.expiresAt <= this.now()) { delete this.data.invites[slug]; changed = true; }
    }
    if (changed) this.save();
  }
}
