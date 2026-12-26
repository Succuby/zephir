// Tailscale Funnel: gives this PC a public HTTPS address with no port
// forwarding. Zephir itself only listens on 127.0.0.1; Funnel forwards to it.

import { execFile } from 'node:child_process';
import fs from 'node:fs';

const FUNNEL_PORTS = [443, 8443, 10000];

function findTailscale() {
  const candidates = [
    process.env.ZEPHIR_TAILSCALE,
    'C:\\Program Files\\Tailscale\\tailscale.exe',
    'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
    '/usr/bin/tailscale',
    '/usr/local/bin/tailscale',
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return 'tailscale'; // hope it is on PATH
}

function run(bin, args, timeout = 20_000) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err?.code, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

const SHARED_PATH = '/zephir';
const slotUrl = (host, port, path) => `https://${host}${port === 443 ? '' : `:${port}`}${path}`;

/**
 * Pick where on this PC's public address Zephir goes. Returns { port, path } or null.
 *
 * path '' is a whole port of our own. When every Funnel port is taken by other
 * apps, share one that is ALREADY public, under /zephir, without touching the
 * other app's route. Funnel is switched on per port, so a port that is only
 * served inside the tailnet is never used: that would publish the other app.
 */
export function pickSlot(cfg, host, target, saved = {}) {
  const inUse = (port) => !!(cfg.TCP?.[String(port)] || cfg.Web?.[`${host}:${port}`]);
  const isPublic = (port) => !!cfg.AllowFunnel?.[`${host}:${port}`];
  const proxyAt = (port, path) => cfg.Web?.[`${host}:${port}`]?.Handlers?.[path || '/']?.Proxy || null;
  const taken = (port, path) => !!cfg.Web?.[`${host}:${port}`]?.Handlers?.[path || '/'];
  const ours = (port, path) => isPublic(port) && proxyAt(port, path) === target;
  const usable = (port, path) => {
    if (!inUse(port)) return true;
    if (!isPublic(port)) return false;
    return ours(port, path) || (path !== '' && !taken(port, path));
  };

  // Same place as last time, so links already sent out keep working.
  if (FUNNEL_PORTS.includes(saved.port) && usable(saved.port, saved.path || '')) return { port: saved.port, path: saved.path || '' };
  for (const path of ['', SHARED_PATH]) for (const port of FUNNEL_PORTS) if (ours(port, path)) return { port, path };
  for (const port of FUNNEL_PORTS) if (!inUse(port)) return { port, path: '' };
  for (const port of [...FUNNEL_PORTS].reverse()) if (usable(port, SHARED_PATH)) return { port, path: SHARED_PATH };
  return null;
}

async function serveConfig(bin) {
  const serve = await run(bin, ['serve', 'status', '--json']);
  if (!serve.ok) return null;
  try { return JSON.parse(serve.stdout || '{}') || {}; } catch { return null; }
}

/**
 * Start (or reuse) a Funnel to http://127.0.0.1:<localPort>.
 * Returns { ok, url?, origin?, port?, path?, error?, help? } - never throws.
 */
export async function startFunnel(localPort, saved = {}) {
  const bin = findTailscale();
  const target = `http://127.0.0.1:${localPort}`;

  const st = await run(bin, ['status', '--json']);
  if (!st.ok && !st.stdout) {
    return { ok: false, error: 'TAILSCALE_MISSING', help: 'Install Tailscale from https://tailscale.com/download and sign in, then restart Zephir.' };
  }
  let status;
  try { status = JSON.parse(st.stdout); } catch { return { ok: false, error: 'TAILSCALE_STATUS', help: st.stderr || st.stdout }; }
  if (status.BackendState !== 'Running' || !status.Self) {
    return { ok: false, error: 'TAILSCALE_STOPPED', help: 'Open Tailscale and sign in (it must say Connected), then restart Zephir.' };
  }
  const host = String(status.Self.DNSName || '').replace(/\.$/, '');
  if (!host) return { ok: false, error: 'NO_MAGICDNS', help: 'Turn on MagicDNS and HTTPS certificates in the Tailscale admin console.' };

  // Without knowing what is already served we could overwrite another app: stop.
  const cfg = await serveConfig(bin);
  if (!cfg) return { ok: false, error: 'TAILSCALE_STATUS', help: 'Could not read what Tailscale is already sharing on this PC. Try again.' };
  const slot = pickSlot(cfg, host, target, saved);
  if (!slot) {
    return { ok: false, error: 'NO_FREE_FUNNEL_PORT', help: 'Funnel ports 443, 8443 and 10000 are all used by other apps on this PC, and none can be shared.' };
  }

  const args = [`--https=${slot.port}`, ...(slot.path ? [`--set-path=${slot.path}`] : []), target];
  const res = await run(bin, ['funnel', '--bg', '--yes', ...args], 45_000);
  if (!res.ok) {
    // Older CLIs have no --yes.
    const retry = await run(bin, ['funnel', '--bg', ...args], 45_000);
    if (!retry.ok) {
      const text = `${res.stderr}\n${res.stdout}\n${retry.stderr}\n${retry.stdout}`;
      const link = text.match(/https:\/\/login\.tailscale\.com\/\S+/)?.[0];
      return {
        ok: false,
        error: 'FUNNEL_REFUSED',
        help: link
          ? `Funnel is not enabled for this tailnet yet. Open ${link} , allow it, then restart Zephir.`
          : `Tailscale refused to start Funnel: ${text.trim().slice(0, 400)}`,
      };
    }
  }
  return { ok: true, url: slotUrl(host, slot.port, slot.path), origin: slotUrl(host, slot.port, ''), ...slot, host, target, bin };
}

/** Is our route still there? Another app on the same port may have removed it. */
export async function funnelAlive(info) {
  const cfg = await serveConfig(info.bin);
  if (!cfg) return true; // can't tell: leave it alone
  const key = `${info.host}:${info.port}`;
  return !!cfg.AllowFunnel?.[key] && cfg.Web?.[key]?.Handlers?.[info.path || '/']?.Proxy === info.target;
}

/** Remove only Zephir's own route, never another app's on the same port. */
export async function stopFunnel(info) {
  if (!info?.ok) return;
  await run(info.bin, ['funnel', `--https=${info.port}`, `--set-path=${info.path || '/'}`, 'off'], 10_000);
}
