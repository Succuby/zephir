import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EphemeralStore } from '../server/ephemeral.js';

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test('group message expires 10 minutes after send and is zero-filled', () => {
  const c = clock();
  const gone = [];
  const s = new EphemeralStore({ now: c.now, onExpire: (e) => gone.push(e.id) });
  const env = Buffer.from('secret-envelope');
  const m = s.add({ convId: 'g', convType: 'group', senderId: 'a', envelope: env });
  const held = s.messages.get(m.id).envelope;
  assert.equal(m.expiresAt, 1_000_000 + 600_000);
  c.advance(599_999); s.sweep();
  assert.equal(s.messages.size, 1);
  c.advance(1); s.sweep();
  assert.equal(s.messages.size, 0);
  assert.deepEqual(gone, [m.id]);
  assert.ok(held.every((b) => b === 0), 'buffer zero-filled');
  assert.equal(s.bytes, 0);
});

test('DM timer starts only on the recipient read ack', () => {
  const c = clock();
  const s = new EphemeralStore({ now: c.now });
  const m = s.add({ convId: 'd', convType: 'dm', senderId: 'a', envelope: Buffer.from('x') });
  assert.equal(m.expiresAt, null);
  assert.equal(s.markRead(m.id, 'a'), null, 'sender cannot start the timer');
  c.advance(60 * 60 * 1000); s.sweep();
  assert.equal(s.messages.size, 1, 'unread DM survives an hour');
  const v = s.markRead(m.id, 'b');
  assert.equal(v.expiresAt, c.now() + 600_000);
  c.advance(5000);
  assert.equal(s.markRead(m.id, 'b').expiresAt, v.expiresAt, 'second ack does not extend');
  c.advance(600_000); s.sweep();
  assert.equal(s.messages.size, 0);
});

test('unread DM is destroyed at the hard cap', () => {
  const c = clock();
  const s = new EphemeralStore({ now: c.now, unreadDmMaxMs: 1000 });
  s.add({ convId: 'd', convType: 'dm', senderId: 'a', envelope: Buffer.from('x') });
  c.advance(1000); s.sweep();
  assert.equal(s.messages.size, 0);
});

test('RAM budget evicts oldest first', () => {
  const c = clock();
  const s = new EphemeralStore({ now: c.now, maxBytes: 10 });
  const a = s.add({ convId: 'g', convType: 'group', senderId: 'a', envelope: Buffer.alloc(6, 1) });
  c.advance(1);
  const b = s.add({ convId: 'g', convType: 'group', senderId: 'a', envelope: Buffer.alloc(6, 2) });
  assert.equal(s.get(a.id), null);
  assert.ok(s.get(b.id));
  assert.equal(s.bytes, 6);
});

test('stopAndWipe clears everything', () => {
  const s = new EphemeralStore();
  s.add({ convId: 'g', convType: 'group', senderId: 'a', envelope: Buffer.from('1') });
  s.add({ convId: 'd', convType: 'dm', senderId: 'a', envelope: Buffer.from('2') });
  s.stopAndWipe();
  assert.equal(s.messages.size, 0);
});
