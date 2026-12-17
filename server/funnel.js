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

/**
 * Start (or reuse) a Funnel to http://127.0.0.1:<localPort>.
 * Returns { ok, url?, error?, help? } - never throws.
 */
export async function startFunnel(localPort, { preferredPort } = {}) {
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

  // What is this machine already serving?
  const serve = await run(bin, ['serve', 'status', '--json']);
  let cfg = {};
  try { cfg = JSON.parse(serve.stdout || '{}') || {}; } catch { cfg = {}; }
  const web = cfg.Web || {};
  const proxyFor = (port) => {
    const handlers = web[`${host}:${port}`]?.Handlers || {};
    return handlers['/']?.Proxy || null;
  };

  const order = preferredPort ? [preferredPort, ...FUNNEL_PORTS.filter((p) => p !== preferredPort)] : FUNNEL_PORTS;
  let chosen = null;
  for (const p of order) {
    const existing = proxyFor(p);
    if (existing === target || existing === `http://localhost:${localPort}`) { chosen = p; break; }
    if (!existing && !cfg.TCP?.[String(p)]) { chosen = p; break; }
  }
  if (!chosen) {
    return { ok: false, error: 'NO_FREE_FUNNEL_PORT', help: 'Funnel ports 443, 8443 and 10000 are all used by other apps on this PC.' };
  }

  const res = await run(bin, ['funnel', '--bg', '--yes', `--https=${chosen}`, target], 45_000);
  if (!res.ok) {
    // Older CLIs have no --yes.
    const retry = await run(bin, ['funnel', '--bg', `--https=${chosen}`, target], 45_000);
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
  const url = chosen === 443 ? `https://${host}` : `https://${host}:${chosen}`;
  return { ok: true, url, port: chosen, bin };
}

export async function stopFunnel(info) {
  if (!info?.ok) return;
  await run(info.bin, ['funnel', `--https=${info.port}`, 'off'], 10_000);
}
