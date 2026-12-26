// End-to-end test: real server (no Funnel), real WebCrypto client code, real sockets.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { io as ioc } from 'socket.io-client';
import * as Z from '../public/crypto.js';
import { createZephir } from '../server/index.js';

let z, dir, base, ownerBase;
const sockets = [];

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zephir-test-'));
  z = await createZephir({ dataDir: dir, publicPort: 0, ownerPort: 0, funnel: false, ttlMs: 1500, log: () => {} });
  base = `http://127.0.0.1:${z.publicPort}`;
  ownerBase = `http://127.0.0.1:${z.ownerPort}`;
});

after(async () => {
  sockets.forEach((s) => s.close());
  await z.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function post(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
async function proof(origin, id) {
  const { nonce } = await (await fetch(`${origin}/api/challenge`)).json();
  return { nonce, sig: await Z.signText(id, `zephir-auth:${nonce}`) };
}
function connect(origin, id) {
  return new Promise((resolve, reject) => {
    const s = ioc(origin, {
      transports: ['websocket'],
      auth: async (cb) => cb({ userId: id.userId, ...(await proof(origin, id)) }),
    });
    sockets.push(s);
    s.once('hello', (hello) => resolve({ s, hello }));
    s.once('connect_error', reject);
  });
}
const call = (s, ev, p) => new Promise((r) => s.emit(ev, p, r));
const next = (s, ev) => new Promise((r) => s.once(ev, r));

const owner = await Z.createIdentity();
const alice = await Z.createIdentity();
const bob = await Z.createIdentity();
const ownerUser = () => z.state.users[owner.userId];

test('owner setup only works on the owner port', async () => {
  const bad = await post(`${base}/api/owner/setup`, { name: 'boss', signPub: owner.signPub, encPub: owner.encPub, ...(await proof(base, owner)) });
  assert.equal(bad.status, 404);
  const ok = await post(`${ownerBase}/api/owner/setup`, { name: 'boss', signPub: owner.signPub, encPub: owner.encPub, ...(await proof(ownerBase, owner)) });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.userId, owner.userId);
  const again = await post(`${ownerBase}/api/owner/setup`, { name: 'x', signPub: alice.signPub, encPub: alice.encPub, ...(await proof(ownerBase, alice)) });
  assert.equal(again.status, 409);
});

test('strangers cannot connect', async () => {
  await assert.rejects(connect(base, alice), /UNAUTHORIZED/);
});

test('join with a forged signature is refused', async () => {
  const { nonce } = await (await fetch(`${base}/api/challenge`)).json();
  const r = await post(`${base}/api/join`, { kind: 'dm', id: 'x', token: 'y', name: 'eve', signPub: alice.signPub, encPub: alice.encPub, nonce, sig: 'A'.repeat(86) });
  assert.equal(r.status, 401);
});

let dmConvId;
test('DM link: create, peek, join, single use', async () => {
  const { s } = await connect(ownerBase, owner);
  const inv = await call(s, 'dm-invite', { slug: 'For Alice!' });
  assert.ok(inv.ok);
  const u = new URL(inv.url);
  assert.equal(u.pathname, '/j/for-alice');
  const [token, fp] = u.hash.slice(1).split('.');
  assert.ok(owner.userId.startsWith(fp));

  const peek = await post(`${base}/api/invite/peek`, { kind: 'dm', id: 'for-alice', token });
  assert.equal(peek.body.name, 'boss');
  assert.equal(await Z.keysMatchId(peek.body.by), true);

  const wrong = await post(`${base}/api/invite/peek`, { kind: 'dm', id: 'for-alice', token: 'nope' });
  assert.equal(wrong.status, 404);

  const convEvent = next(s, 'conv');
  const j = await post(`${base}/api/join`, { kind: 'dm', id: 'for-alice', token, name: 'alice 🦊', signPub: alice.signPub, encPub: alice.encPub, ...(await proof(base, alice)) });
  assert.equal(j.status, 200);
  assert.equal(j.body.userId, alice.userId);
  dmConvId = j.body.convId;
  const ev = await convEvent;
  assert.equal(ev.conv.id, dmConvId);

  const reuse = await post(`${base}/api/join`, { kind: 'dm', id: 'for-alice', token, name: 'bob', signPub: bob.signPub, encPub: bob.encPub, ...(await proof(base, bob)) });
  assert.equal(reuse.status, 404);
});

test('DM: encrypted end to end, timer starts on read, then shredded', async () => {
  const o = await connect(ownerBase, owner);
  const a = await connect(base, alice);
  assert.equal(a.hello.convs.length, 1);
  const members = a.hello.users;
  for (const u of members) assert.equal(await Z.keysMatchId(u), true);

  const env = await Z.sealMessage(owner, dmConvId, members, { text: 'hello 👋🏽 ❤️‍🔥' });
  const got = next(a.s, 'msg');
  const sent = await call(o.s, 'send', { convId: dmConvId, env });
  assert.ok(sent.ok);
  const m = await got;
  assert.equal(m.expiresAt, null);
  assert.ok(!Buffer.from(m.env).toString().includes('hello'), 'server only sees ciphertext');
  const plain = await Z.openMessage(alice, dmConvId, ownerUser(), new Uint8Array(m.env));
  assert.equal(plain.text, 'hello 👋🏽 ❤️‍🔥');

  // a tampered envelope fails verification
  const t = JSON.parse(Buffer.from(m.env).toString());
  t.ct = t.ct.slice(0, -2) + (t.ct.at(-2) === 'A' ? 'B' : 'A') + t.ct.slice(-1);
  await assert.rejects(Z.openMessage(alice, dmConvId, ownerUser(), new TextEncoder().encode(JSON.stringify(t))));

  // sender's own ack does nothing; recipient's starts the 10 min (here 1.5 s) clock
  await call(o.s, 'read', { ids: [m.id] });
  assert.equal(z.store.get(m.id).expiresAt, null);
  const timer = next(o.s, 'timer');
  await call(a.s, 'read', { ids: [m.id] });
  const tm = await timer;
  assert.ok(tm.expiresAt > Date.now());
  const gone = await next(a.s, 'gone');
  assert.equal(gone.id, m.id);
  assert.equal(z.store.messages.size, 0);
});

test('group QR: join for good, group messages expire from send', async () => {
  const a = await connect(base, alice);
  const g = await call(a.s, 'group-create', { name: 'night shift' });
  assert.ok(g.ok);
  const u = new URL(g.url);
  const [token] = u.hash.slice(1).split('.');
  const groupId = u.pathname.split('/')[2];

  const j = await post(`${base}/api/join`, { kind: 'group', id: groupId, token, name: 'bob', signPub: bob.signPub, encPub: bob.encPub, ...(await proof(base, bob)) });
  assert.equal(j.status, 200);
  // QR is reusable: bob joining again just returns the same group
  const again = await post(`${base}/api/join`, { kind: 'group', id: groupId, token, name: 'bob', signPub: bob.signPub, encPub: bob.encPub, ...(await proof(base, bob)) });
  assert.equal(again.body.convId, groupId);
  assert.deepEqual(z.state.convs[groupId].members.sort(), [alice.userId, bob.userId].sort());

  const b = await connect(base, bob);
  const users = b.hello.users.filter((x) => z.state.convs[groupId].members.includes(x.id));
  const env = await Z.sealMessage(bob, groupId, users, { text: 'gm' });
  const got = next(a.s, 'msg');
  await call(b.s, 'send', { convId: groupId, env });
  const m = await got;
  assert.ok(m.expiresAt, 'group timer starts at send');
  const plain = await Z.openMessage(alice, groupId, z.state.users[bob.userId], new Uint8Array(m.env));
  assert.equal(plain.text, 'gm');

  // the owner is not in this group and cannot post to it
  const o = await connect(ownerBase, owner);
  const denied = await call(o.s, 'send', { convId: groupId, env });
  assert.equal(denied.error, 'NOT_MEMBER');

  // rotating the QR kills the old one
  const rot = await call(a.s, 'group-rotate', { convId: groupId });
  assert.ok(rot.ok);
  const old = await post(`${base}/api/invite/peek`, { kind: 'group', id: groupId, token });
  assert.equal(old.status, 404);
});

test('colour picker is validated by the server', async () => {
  const a = await connect(base, alice);
  assert.equal((await call(a.s, 'profile', { color: '#050505' })).error, 'BAD_COLOR');
  assert.equal((await call(a.s, 'profile', { color: 'red' })).error, 'BAD_COLOR');
  const ok = await call(a.s, 'profile', { color: '#00e5ff' });
  assert.equal(ok.me.color, '#00E5FF');
});

test('admin actions need the owner on the owner port', async () => {
  const a = await connect(base, alice);
  assert.equal((await call(a.s, 'admin-users', {})).error, 'FORBIDDEN');
  const viaPublic = await connect(base, owner);
  assert.equal((await call(viaPublic.s, 'admin-users', {})).error, 'FORBIDDEN');
  const o = await connect(ownerBase, owner);
  const list = await call(o.s, 'admin-users', {});
  assert.equal(list.users.length, 3);
  const removed = await call(o.s, 'admin-remove', { userId: bob.userId });
  assert.ok(removed.ok);
  await assert.rejects(connect(base, bob), /UNAUTHORIZED/);
});

test('nothing but account data is on disk', async () => {
  z.state.saveNow();
  const files = fs.readdirSync(dir);
  assert.deepEqual(files.sort(), ['state.json']);
  const text = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
  // whole JSON strings: random base64 keys can contain 'gm' by chance
  assert.ok(!text.includes('hello') && !text.includes('"gm"'));
});
