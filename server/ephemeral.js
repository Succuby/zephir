// Zephir RAM-only message store.
//
// Nothing in here ever touches the disk. Every message body is an opaque,
// end-to-end encrypted envelope held as a Buffer so it can be zero-filled
// before it is dropped. The server cannot read message contents.
//
// Timers:
//   group message -> expires 10 min after it is sent
//   DM            -> expires 10 min after the recipient's read ack
//                    (an unread DM is still destroyed after UNREAD_DM_MAX_MS)

import crypto from 'node:crypto';

export const TEN_MINUTES_MS = 10 * 60 * 1000;
export const UNREAD_DM_MAX_MS = 24 * 60 * 60 * 1000;

export class EphemeralStore {
  constructor({
    onExpire = null,
    ttlMs = TEN_MINUTES_MS,
    unreadDmMaxMs = UNREAD_DM_MAX_MS,
    maxBytes = 256 * 1024 * 1024,
    now = () => Date.now(),
  } = {}) {
    this.messages = new Map(); // id -> entry
    this.onExpire = onExpire; // ({ id, convId }) => void
    this.ttlMs = ttlMs;
    this.unreadDmMaxMs = unreadDmMaxMs;
    this.maxBytes = maxBytes;
    this.bytes = 0;
    this.now = now;
    this.timer = null;
  }

  start(intervalMs = 1000) {
    if (this.timer) return;
    this.timer = setInterval(() => this.sweep(), intervalMs);
    this.timer.unref?.();
  }

  stopAndWipe() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const id of [...this.messages.keys()]) this.shred(id, { emit: false });
    this.bytes = 0;
  }

  /**
   * @param {object} p
   * @param {string} p.convId
   * @param {'dm'|'group'} p.convType
   * @param {string} p.senderId
   * @param {Buffer} p.envelope  encrypted envelope bytes (copied, caller may reuse)
   */
  add({ convId, convType, senderId, envelope }) {
    if (convType !== 'dm' && convType !== 'group') throw new Error('bad conversation type');
    if (!Buffer.isBuffer(envelope) || envelope.length === 0) throw new Error('empty message');
    if (envelope.length > this.maxBytes) throw new Error('message too large');
    this.makeRoom(envelope.length);

    const createdAt = this.now();
    const entry = {
      id: crypto.randomUUID(),
      convId,
      convType,
      senderId,
      envelope: Buffer.from(envelope),
      createdAt,
      readAt: null,
      expiresAt: convType === 'group' ? createdAt + this.ttlMs : null,
      hardExpiresAt: convType === 'dm' ? createdAt + this.unreadDmMaxMs : null,
    };
    this.bytes += entry.envelope.length;
    this.messages.set(entry.id, entry);
    return this.view(entry);
  }

  /** Recipient read a DM: start its 10 minute countdown. Returns the new view or null. */
  markRead(id, readerId) {
    const e = this.messages.get(id);
    if (!e || e.convType !== 'dm' || e.senderId === readerId) return null;
    if (e.readAt === null) {
      e.readAt = this.now();
      e.expiresAt = e.readAt + this.ttlMs;
    }
    return this.view(e);
  }

  /** Oldest messages go first when the RAM budget is full. */
  makeRoom(incoming) {
    if (this.bytes + incoming <= this.maxBytes) return;
    const oldest = [...this.messages.values()].sort((a, b) => a.createdAt - b.createdAt);
    for (const e of oldest) {
      this.shred(e.id, { emit: true });
      if (this.bytes + incoming <= this.maxBytes) break;
    }
  }

  shred(id, { emit = true } = {}) {
    const e = this.messages.get(id);
    if (!e) return false;
    this.bytes = Math.max(0, this.bytes - e.envelope.length);
    e.envelope.fill(0);
    e.envelope = null;
    e.senderId = '';
    this.messages.delete(id);
    if (emit && this.onExpire) this.onExpire({ id, convId: e.convId });
    return true;
  }

  /** Remove every message of a conversation (e.g. group deleted). */
  shredConversation(convId) {
    for (const e of [...this.messages.values()]) if (e.convId === convId) this.shred(e.id);
  }

  isExpired(e, now = this.now()) {
    return (e.expiresAt !== null && now >= e.expiresAt) ||
      (e.hardExpiresAt !== null && now >= e.hardExpiresAt);
  }

  sweep(now = this.now()) {
    for (const e of [...this.messages.values()]) if (this.isExpired(e, now)) this.shred(e.id);
  }

  listForConversation(convId, now = this.now()) {
    const out = [];
    for (const e of [...this.messages.values()]) {
      if (e.convId !== convId) continue;
      if (this.isExpired(e, now)) { this.shred(e.id); continue; }
      out.push(this.view(e));
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id) {
    const e = this.messages.get(id);
    return e ? this.view(e) : null;
  }

  view(e) {
    return {
      id: e.id,
      convId: e.convId,
      senderId: e.senderId,
      envelope: e.envelope,
      createdAt: e.createdAt,
      readAt: e.readAt,
      expiresAt: e.expiresAt,
      hardExpiresAt: e.hardExpiresAt,
    };
  }
}
