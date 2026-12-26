// Where Zephir goes on the PC's public address, next to other apps.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pickSlot } from '../server/funnel.js';
import { createZephir } from '../server/index.js';

const H = 'pc.tail.ts.net';
const T = 'http://127.0.0.1:18842';
/** entries: { port: { public: bool, routes: { path: target } } } */
function cfg(entries) {
  const c = { TCP: {}, Web: {}, AllowFunnel: {} };
  for (const [port, e] of Object.entries(entries)) {
    c.TCP[port] = { HTTPS: true };
    c.Web[`${H}:${port}`] = { Handlers: Object.fromEntries(Object.entries(e.routes).map(([p, t]) => [p, { Proxy: t }])) };
    if (e.public) c.AllowFunnel[`${H}:${port}`] = true;
  }
  return c;
}
const other = { public: true, routes: { '/': 'http://127.0.0.1:1' } };
const priv = { public: false, routes: { '/': 'http://127.0.0.1:2' } };

test('takes a whole free port when there is one', () => {
  assert.deepEqual(pickSlot({}, H, T), { port: 443, path: '' });
  assert.deepEqual(pickSlot(cfg({ 443: other }), H, T), { port: 8443, path: '' });
});

test('shares a public port, and never a tailnet-only one', () => {
  assert.deepEqual(pickSlot(cfg({ 443: other, 8443: priv, 10000: other }), H, T), { port: 10000, path: '/zephir' });
  assert.equal(pickSlot(cfg({ 443: priv, 8443: priv, 10000: priv }), H, T), null);
  // not even when it was ours in an earlier session
  assert.deepEqual(pickSlot(cfg({ 443: other, 8443: priv }), H, T, { port: 8443, path: '/zephir' }), { port: 10000, path: '' });
});

test('keeps its old address so sent links stay valid', () => {
  const saved = { port: 10000, path: '/zephir' };
  assert.deepEqual(pickSlot(cfg({ 443: other, 8443: priv }), H, T, saved), saved);
  assert.deepEqual(pickSlot({}, H, T, saved), saved);
  const mine = cfg({ 443: other, 10000: { public: true, routes: { '/': 'x', '/zephir': T } } });
  assert.deepEqual(pickSlot(mine, H, T), saved);
});

test('does not overwrite another app on its old address', () => {
  assert.deepEqual(pickSlot(cfg({ 443: other, 8443: priv, 10000: other }), H, T, { port: 10000, path: '' }), { port: 10000, path: '/zephir' });
});

test('a taken local port does not stop the server', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zephir-port-'));
  const squatter = http.createServer((q, r) => r.end('not zephir'));
  await new Promise((r) => squatter.listen(0, '127.0.0.1', r));
  const busy = squatter.address().port;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ publicPort: busy }));
  const z = await createZephir({ dataDir: dir, ownerPort: 0, funnel: false, log: () => {} });
  try {
    assert.notEqual(z.publicPort, busy);
    const info = await (await fetch(`http://127.0.0.1:${z.publicPort}/api/info`)).json();
    assert.equal(info.publicUrl, `http://127.0.0.1:${z.publicPort}`);
    const page = await (await fetch(`http://127.0.0.1:${z.publicPort}/`)).text();
    assert.ok(!page.includes('%BASE%'));
    await assert.rejects(createZephir({ dataDir: dir, publicPort: 0, ownerPort: z.ownerPort, funnel: false, log: () => {} }), /used by another program/);
  } finally {
    await z.close();
    squatter.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
