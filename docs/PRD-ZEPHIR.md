# PRD-ZEPHIR.md — Sovereign Ephemeral Communications Platform (Forked from `ancsemi/Haven`)

## 1. Executive Summary & Architectural Vision
**Zephir** is a self-hosted, zero-Docker, zero-disk-message-persistence, end-to-end encrypted communications platform forked from [`ancsemi/Haven`](https://github.com/ancsemi/Haven).

* **Zero-Docker Host PC:** Runs natively on Windows and Linux/macOS with a single install/run flow. No containers, no port forwarding, no public LAN/WAN exposure.
* **Tailscale-Only Custom Link Access:** Only holders of an admin-issued, customizable invite link can join. Access routes through Tailscale (`100.64.0.0/10` / MagicDNS) with custom slugs/handles and device-bound verification.
* **Integrated Android VPN Masking:** The Android APK embeds a `VpnService` (`libtailscale` / WireGuard-Go) tunnel and kill-switch to mask client traffic and prevent IP leaks.
* **RAM-Only Ephemeral Messaging:** Neither the server nor the Android client ever writes chat messages, DMs, attachments, or message logs to disk. Common channel messages expire **10 minutes** after creation; Direct Messages (DMs) expire **10 minutes** after recipient read confirmation (`DM_READ_ACK`).
* **True Black Minimal Terminal Aesthetic:** True black (`#000000`) background, minimal hairline borders, monospace terminal typography by default, terminal green (`#00FF66`) default text, full emoji support, and a per-user text color selector.

---

## 2. Non-Negotiable Requirements
1. **No Docker Required:** Native startup scripts/binaries only.
2. **PC as Server:** Windows/Linux host runs the Zephir server and binds strictly to `127.0.0.1` (local admin) and the Tailscale interface IP (`100.x.y.z` / `fd7a:115c:a1e0::/48`).
3. **Exclusive Link Owners:** Unauthenticated or uninvited clients are dropped before serving app state. Links can be customized by the admin (slug/label) and bound to a device/user upon claim.
4. **Tailscale Routing + Customizability:** Admin defines custom server hostname/slug and invite slugs over Tailscale.
5. **Integrated VPN on Android:** Single APK handles tunnel setup, traffic masking, and kill-switch behavior—no separate Tailscale app needed by end users.
6. **Zero Disk Persistence for Chat Data:** Messages, DMs, attachments, and message history exist only in volatile RAM (`Map` / `Buffer`), zero-filled (`fill(0)`) before deletion, and wiped on shutdown.
7. **Ephemeral Timers:**
   * **Common Channels:** Self-destruct **10 minutes (`600_000 ms`)** after message creation.
   * **Direct Messages:** Self-destruct **10 minutes (`600_000 ms`)** after recipient read confirmation (`DM_READ_ACK`).
8. **True Black Minimal Terminal UI + Emoji + Per-User Text Color:**
   * True black `#000000` canvas, `#0A0A0A` subtle surfaces, `#1A1A1A` 1px borders.
   * Monospace terminal font stack by default (`JetBrains Mono`, `Fira Code`, `Cascadia Mono`, `monospace`).
   * Default message text color: terminal green (`#00FF66`).
   * Full Unicode emoji rendering (including ZWJ sequences and skin tones).
   * Per-user customizable text color selector (with safe contrast validation against `#000000`).

---

## 3. Architecture Overview

```text
+-----------------------------------------------------------------------+
| HOST PC (Windows / Linux) — Zephir Server (Zero Docker)               |
|                                                                       |
|  +-------------------------+    +-----------------------------------+  |
|  | Zephir Node Core        |    | Tailscale Control / ACL Layer     |  |
|  | (Haven Fork)            |<-->| • Binds 127.0.0.1 + 100.x.y.z     |  |
|  | • RAM-Only Store        |    | • Custom Slug / Hostname Routing  |  |
|  | • 10m Channel / DM Reaper|   | • Ephemeral Auth Key Minting      |  |
|  +-------------------------+    +-----------------+-----------------+  |
+---------------------------------------------------|-------------------+
                                                    | WireGuard / DERP
                                                    v
+-----------------------------------------------------------------------+
| ANDROID CLIENT (Zephir.apk)                                           |
|                                                                       |
|  • Embedded VpnService (libtailscale / WireGuard-Go) + Kill-Switch    |
|  • Custom Invite Link Handler (zephir://join/<slug>#<token>)          |
|  • RAM-Only Message State + FLAG_SECURE (No Disk Chat Cache)          |
|  • True Black (#000000) Terminal UI + Green (#00FF66) Default + Emoji |
|  • Per-User Text Color Picker                                         |
+-----------------------------------------------------------------------+
```

---

## 4. Functional & Technical Specifications

### 4.1 RAM-Only Ephemeral Store & 10-Minute Reaper (`/server/src/ephemeral/`)
* Channel messages set `expiresAt = createdAt + 600_000` immediately upon creation.
* DMs start with `expiresAt = null` until the recipient sends `DM_READ_ACK`, at which point the server sets `readConfirmedAt = Date.now()` and `expiresAt = readConfirmedAt + 600_000`, broadcasting `DM_COUNTDOWN_STARTED` to both parties.
* A background sweep runs every `1000ms`, zero-fills any `Buffer` attachments (`buf.fill(0)`), clears strings, deletes entries from the `Map`, and emits `MESSAGE_SHREDDED`.
* `SIGINT` and `SIGTERM` wipe all stored messages and buffers immediately on exit.

### 4.2 Customizable Tailscale Link Gate (`/server/src/network/`)
* Admins create custom-slug invite links (`zephir://join/<custom-slug>?payload=...`) backed by a Tailscale pre-auth key and a signed invite token.
* Requests without a valid session or valid invite token are rejected immediately at the middleware layer.
* First claim binds the invite to the client's device public key (TOFU).

### 4.3 Android APK with Embedded VPN Masking (`/android/`)
* Uses Android `VpnService` with an embedded Tailscale/WireGuard userspace engine (`libtailscale` / Go mobile binding).
* Masks user IP/routing over the encrypted mesh and blocks non-VPN fallback if the tunnel drops.
* Sets `WindowManager.LayoutParams.FLAG_SECURE` and keeps messages strictly in memory.

### 4.4 True Black Minimal UI, Terminal Font, Emoji & Per-User Text Color
* **Theme Tokens:**
  * Background: `#000000`
  * Surface: `#080808` / `#0E0E0E`
  * Border: `1px solid #1C1C1C`
  * Default Text Color: `#00FF66` (Terminal Green)
  * Font Family: `'JetBrains Mono', 'Fira Code', 'Cascadia Code', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Noto Color Emoji', monospace`
* **Emoji Support:** Never strip or ASCII-replace Unicode emoji; use system emoji fallback (`Noto Color Emoji` / `Apple Color Emoji` / Android emoji font) alongside monospace text.
* **Per-User Text Color Selector:** Each user selects their own outbound message text color (`userTextColor` hex value, e.g., `#00FF66`, `#39FF14`, `#00E5FF`, `#FFB000`, `#FF4D6D`, `#E2E8F0`) from a preset + custom hex picker. The server validates hex format (`^#[0-9A-Fa-f]{6}$`) and enforces a minimum luminance floor so text never blends invisibly into `#000000`.

---

## 5. Built-In Code Samples

### 5.1 Server: RAM-Only Ephemeral Store & 10m Channel / DM Reaper (`server/src/ephemeral/ephemeralStore.js`)

```javascript
import crypto from 'node:crypto';

const TEN_MINUTES_MS = 10 * 60 * 1000;

export class EphemeralStore {
  constructor({ onExpire, maxMediaBytes = 256 * 1024 * 1024 } = {}) {
    this.messages = new Map();
    this.onExpire = onExpire; // ({ messageId, channelId, scopeType }) => void
    this.maxMediaBytes = maxMediaBytes;
    this.currentMediaBytes = 0;
    this.sweepTimer = null;
  }

  start(intervalMs = 1000) {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweep(), intervalMs);
    this.sweepTimer.unref();
  }

  stopAndWipe() {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const id of Array.from(this.messages.keys())) {
      this.shred(id, { emit: false });
    }
  }

  createMessage({
    channelId,
    scopeType, // 'channel' | 'dm'
    senderId,
    senderHandle,
    textColor = '#00FF66',
    ciphertext,
    mediaBuffer = null,
    mediaMime = null,
  }) {
    if (scopeType !== 'channel' && scopeType !== 'dm') {
      throw new Error('Invalid scopeType: must be "channel" or "dm"');
    }

    let safeMedia = null;
    if (mediaBuffer && Buffer.isBuffer(mediaBuffer) && mediaBuffer.length > 0) {
      if (mediaBuffer.length > this.maxMediaBytes) {
        throw new Error('Attachment exceeds RAM limit');
      }
      this.evictMediaIfNeeded(mediaBuffer.length);
      safeMedia = Buffer.from(mediaBuffer);
      this.currentMediaBytes += safeMedia.length;
    }

    const now = Date.now();
    const id = crypto.randomUUID();
    // Common chat: self-destructs 10m after creation.
    // DM: starts null until recipient confirms read, then 10m after read confirmation.
    const expiresAt = scopeType === 'channel' ? now + TEN_MINUTES_MS : null;

    const entry = {
      id,
      channelId,
      scopeType,
      senderId,
      senderHandle,
      textColor,
      ciphertext,
      mediaBuffer: safeMedia,
      mediaMime: safeMedia ? mediaMime : null,
      createdAt: now,
      readConfirmedAt: null,
      expiresAt,
    };

    this.messages.set(id, entry);
    return this.toPublicView(entry);
  }

  confirmDmRead(messageId, readerId) {
    const entry = this.messages.get(messageId);
    if (!entry || entry.scopeType !== 'dm') return null;
    if (entry.senderId === readerId) return null; // Only recipient triggers read destruction timer

    if (!entry.readConfirmedAt) {
      const readAt = Date.now();
      entry.readConfirmedAt = readAt;
      entry.expiresAt = readAt + TEN_MINUTES_MS;
    }

    return {
      messageId: entry.id,
      channelId: entry.channelId,
      readConfirmedAt: entry.readConfirmedAt,
      expiresAt: entry.expiresAt,
    };
  }

  evictMediaIfNeeded(incomingBytes) {
    if (this.currentMediaBytes + incomingBytes <= this.maxMediaBytes) return;
    // Evict oldest messages holding media buffers first
    const entriesWithMedia = Array.from(this.messages.values())
      .filter((m) => m.mediaBuffer)
      .sort((a, b) => a.createdAt - b.createdAt);

    for (const item of entriesWithMedia) {
      this.zeroAndDropMedia(item);
      if (this.currentMediaBytes + incomingBytes <= this.maxMediaBytes) break;
    }
  }

  zeroAndDropMedia(entry) {
    if (entry.mediaBuffer && Buffer.isBuffer(entry.mediaBuffer)) {
      entry.mediaBuffer.fill(0);
      this.currentMediaBytes = Math.max(0, this.currentMediaBytes - entry.mediaBuffer.length);
      entry.mediaBuffer = null;
      entry.mediaMime = null;
    }
  }

  shred(messageId, { emit = true } = {}) {
    const entry = this.messages.get(messageId);
    if (!entry) return false;

    this.zeroAndDropMedia(entry);
    entry.ciphertext = '';
    entry.senderHandle = '';
    this.messages.delete(messageId);

    if (emit && typeof this.onExpire === 'function') {
      this.onExpire({
        messageId,
        channelId: entry.channelId,
        scopeType: entry.scopeType,
        purgedAt: Date.now(),
      });
    }
    return true;
  }

  sweep(now = Date.now()) {
    for (const [id, entry] of this.messages.entries()) {
      if (entry.expiresAt !== null && now >= entry.expiresAt) {
        this.shred(id, { emit: true });
      }
    }
  }

  listActiveForChannel(channelId, now = Date.now()) {
    const result = [];
    for (const entry of this.messages.values()) {
      if (entry.channelId !== channelId) continue;
      if (entry.expiresAt !== null && now >= entry.expiresAt) {
        this.shred(entry.id, { emit: true });
        continue;
      }
      result.push(this.toPublicView(entry));
    }
    return result;
  }

  toPublicView(entry) {
    return {
      id: entry.id,
      channelId: entry.channelId,
      scopeType: entry.scopeType,
      senderId: entry.senderId,
      senderHandle: entry.senderHandle,
      textColor: entry.textColor,
      ciphertext: entry.ciphertext,
      hasMedia: Boolean(entry.mediaBuffer),
      mediaMime: entry.mediaMime,
      createdAt: entry.createdAt,
      readConfirmedAt: entry.readConfirmedAt,
      expiresAt: entry.expiresAt,
    };
  }
}
```

---

### 5.2 Server: Tailscale Interface Binding & Customizable Link Gate (`server/src/network/tailscaleGate.js`)

```javascript
import crypto from 'node:crypto';
import os from 'node:os';

export function getTailscaleIpv4Addresses() {
  const interfaces = os.networkInterfaces();
  const tsIps = [];

  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal) {
        // Tailscale CGNAT range: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
        const octets = addr.address.split('.').map(Number);
        if (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) {
          tsIps.push({ iface: name, address: addr.address });
        }
      }
    }
  }
  return tsIps;
}

export class InviteLinkManager {
  constructor({ signingSecret, customHost, tsAddress }) {
    this.signingSecret = signingSecret;
    this.customHost = customHost; // e.g., "zephir-core.tailnet.ts.net" or custom alias
    this.tsAddress = tsAddress;
    this.invites = new Map(); // slug -> inviteRecord
  }

  createCustomInvite({ slug, tsPreAuthKey, maxUses = 1, ttlSeconds = 86400 }) {
    const cleanSlug = slug
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-_]/g, '-');

    if (!cleanSlug) {
      throw new Error('Invalid invite slug');
    }

    const nonce = crypto.randomBytes(16).toString('hex');
    const expiresAt = Date.now() + ttlSeconds * 1000;
    const signature = this.sign(`${cleanSlug}:${nonce}:${expiresAt}:${maxUses}`);

    const record = {
      slug: cleanSlug,
      nonce,
      tsPreAuthKey,
      maxUses,
      uses: 0,
      expiresAt,
      boundDevicePubKey: null,
      signature,
    };

    this.invites.set(cleanSlug, record);

    const bundle = Buffer.from(
      JSON.stringify({
        slug: cleanSlug,
        host: this.customHost,
        tsIp: this.tsAddress,
        tsPreAuthKey,
        nonce,
        expiresAt,
        sig: signature,
      })
    ).toString('base64url');

    return {
      slug: cleanSlug,
      deepLink: `zephir://join/${cleanSlug}?t=${bundle}`,
      expiresAt,
      maxUses,
    };
  }

  claimInvite(slug, providedSig, devicePubKey) {
    const record = this.invites.get(slug);
    if (!record) return { ok: false, reason: 'UNKNOWN_SLUG' };
    if (Date.now() > record.expiresAt) return { ok: false, reason: 'EXPIRED' };
    if (record.uses >= record.maxUses) return { ok: false, reason: 'MAX_USES_REACHED' };

    const expectedSig = this.sign(
      `${record.slug}:${record.nonce}:${record.expiresAt}:${record.maxUses}`
    );
    if (!crypto.timingSafeEqual(Buffer.from(providedSig), Buffer.from(expectedSig))) {
      return { ok: false, reason: 'INVALID_SIGNATURE' };
    }

    // Bind to first-seen Android hardware public key (TOFU)
    if (record.boundDevicePubKey && record.boundDevicePubKey !== devicePubKey) {
      return { ok: false, reason: 'DEVICE_MISMATCH' };
    }

    record.boundDevicePubKey = devicePubKey;
    record.uses += 1;

    return {
      ok: true,
      slug: record.slug,
      devicePubKey,
    };
  }

  sign(payload) {
    return crypto
      .createHmac('sha256', this.signingSecret)
      .update(payload)
      .digest('hex');
  }
}

// Middleware: drop unauthorized requests before serving app state
export function enforceLinkOrSession(inviteManager, verifySessionToken) {
  return (req, res, next) => {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      if (verifySessionToken(token)) return next();
    }

    if (req.path === '/api/invite/claim' && req.method === 'POST') {
      return next();
    }

    // Drop connection without leaking app structure
    res.socket?.destroy();
  };
}
```

---

### 5.3 Zero-Docker Native Startup Script (`server/start-zephir.sh`)

```bash
#!/usr/bin/env bash
set -euo pipefail

# Zephir Zero-Docker Native Launcher (Linux / macOS)
# Binds strictly to localhost (127.0.0.1) and Tailscale interface (100.64.0.0/10).
# Zero message or chat data is ever written to disk.

export NODE_ENV="production"
export ZEPHIR_RAM_ONLY_MESSAGES="true"
export ZEPHIR_CHANNEL_TTL_MS="600000"
export ZEPHIR_DM_READ_TTL_MS="600000"
export ZEPHIR_DEFAULT_TEXT_COLOR="#00FF66"

if ! command -v node >/dev/null 2>&1; then
  echo "[Zephir] Node.js 22+ is required. Install Node.js natively (no Docker required)."
  exit 1
fi

if ! command -v tailscale >/dev/null 2>&1; then
  echo "[Zephir] Tailscale CLI not found. Please install Tailscale so custom links can route over the mesh."
  exit 1
fi

TS_IP="$(tailscale ip -4 2>/dev/null | head -n1 || true)"
if [[ -z "$TS_IP" ]]; then
  echo "[Zephir] Tailscale is not connected. Run 'tailscale up' first."
  exit 1
fi

echo "[Zephir] Starting server natively on Tailscale IP: ${TS_IP} (RAM-only messages, zero Docker)"
exec node ./src/server.js --bind-ts-ip "${TS_IP}" --bind-admin "127.0.0.1"
```

---

### 5.4 Web / Terminal UI: True Black Theme, Terminal Font, Emoji & Per-User Text Color (`ui/TerminalChat.tsx`)

```tsx
import React, { useEffect, useMemo, useState } from 'react';

export interface EphemeralMessage {
  id: string;
  channelId: string;
  scopeType: 'channel' | 'dm';
  senderId: string;
  senderHandle: string;
  textColor: string; // Per-user customizable color; defaults to #00FF66
  body: string;
  createdAt: number;
  readConfirmedAt: number | null;
  expiresAt: number | null;
}

const TERMINAL_COLOR_PRESETS = [
  { name: 'Phosphor Green', hex: '#00FF66' },
  { name: 'Matrix Lime', hex: '#7CFF00' },
  { name: 'Cyan CRT', hex: '#00E5FF' },
  { name: 'Amber VT220', hex: '#FFB000' },
  { name: 'Crimson Alert', hex: '#FF3B5C' },
  { name: 'Violet Signal', hex: '#C77DFF' },
  { name: 'Raw Chalk', hex: '#E5E7EB' },
];

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

function sanitizeTextColor(input: string): string {
  if (!HEX_COLOR_RE.test(input)) return '#00FF66';
  // Prevent near-black colors from disappearing on #000000
  const r = parseInt(input.slice(1, 3), 16);
  const g = parseInt(input.slice(3, 5), 16);
  const b = parseInt(input.slice(5, 7), 16);
  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luma < 45 ? '#00FF66' : input.toUpperCase();
}

function formatRemaining(expiresAt: number | null, now: number): string {
  if (expiresAt === null) return 'DM: WAITING_READ_ACK';
  const remMs = Math.max(0, expiresAt - now);
  const totalSec = Math.ceil(remMs / 1000);
  const mins = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const secs = String(totalSec % 60).padStart(2, '0');
  return `PURGE ${mins}:${secs}`;
}

export const TerminalChat: React.FC<{
  channelName: string;
  scopeType: 'channel' | 'dm';
  currentUserId: string;
  initialMessages: EphemeralMessage[];
  onSend: (payload: { body: string; textColor: string }) => void;
  onDmVisible?: (messageIds: string[]) => void;
}> = ({ channelName, scopeType, currentUserId, initialMessages, onSend, onDmVisible }) => {
  const [messages, setMessages] = useState<EphemeralMessage[]>(initialMessages);
  const [draft, setDraft] = useState('');
  const [myTextColor, setMyTextColor] = useState<string>('#00FF66');
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    setMessages(initialMessages);
  }, [initialMessages]);

  // 1-second local reaper & countdown clock (RAM-only, never touches disk)
  useEffect(() => {
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      setMessages((prev) =>
        prev.filter((m) => m.expiresAt === null || m.expiresAt > current)
      );
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Trigger DM read confirmation when unread incoming DMs are viewed
  const unreadIncomingDmIds = useMemo(() => {
    if (scopeType !== 'dm') return [];
    return messages
      .filter((m) => m.senderId !== currentUserId && m.readConfirmedAt === null)
      .map((m) => m.id);
  }, [messages, scopeType, currentUserId]);

  useEffect(() => {
    if (unreadIncomingDmIds.length > 0 && onDmVisible) {
      onDmVisible(unreadIncomingDmIds);
    }
  }, [unreadIncomingDmIds, onDmVisible]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) return;
    onSend({ body: trimmed, textColor: sanitizeTextColor(myTextColor) });
    setDraft('');
  };

  return (
    <div
      style={{
        backgroundColor: '#000000',
        color: '#00FF66',
        fontFamily:
          "'JetBrains Mono', 'Fira Code', 'Cascadia Code', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Noto Color Emoji', 'Apple Color Emoji', monospace",
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        border: '1px solid #161616',
      }}
    >
      {/* Minimal Header */}
      <header
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          padding: '10px 14px',
          borderBottom: '1px solid #1A1A1A',
          backgroundColor: '#050505',
          fontSize: '12px',
        }}
      >
        <div>
          <span style={{ color: '#00FF66' }}>ZEPHIR://</span>
          <span style={{ color: '#FFFFFF' }}>{channelName}</span>
          <span style={{ color: '#666666', marginLeft: '10px' }}>
            [{scopeType === 'channel' ? 'RAM-ONLY • 10M FROM SEND' : 'RAM-ONLY • 10M POST-READ'}]
          </span>
        </div>

        {/* Per-User Text Color Selector */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span style={{ color: '#888888' }}>TEXT_COLOR:</span>
          {TERMINAL_COLOR_PRESETS.map((preset) => (
            <button
              key={preset.hex}
              type="button"
              title={preset.name}
              onClick={() => setMyTextColor(preset.hex)}
              style={{
                width: '14px',
                height: '14px',
                backgroundColor: preset.hex,
                border:
                  myTextColor === preset.hex ? '2px solid #FFFFFF' : '1px solid #2A2A2A',
                padding: 0,
                cursor: 'pointer',
              }}
            />
          ))}
          <input
            type="color"
            aria-label="Custom text color"
            value={myTextColor}
            onChange={(e) => setMyTextColor(sanitizeTextColor(e.target.value))}
            style={{
              width: '22px',
              height: '18px',
              backgroundColor: '#000000',
              border: '1px solid #2A2A2A',
              padding: 0,
              cursor: 'pointer',
            }}
          />
        </div>
      </header>

      {/* Ephemeral Message Stream */}
      <main
        style={{
          flex: 1,
          overflowY: 'auto',
          padding: '14px',
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
        }}
      >
        {messages.map((msg) => {
          const activeColor = sanitizeTextColor(msg.textColor || '#00FF66');
          return (
            <div
              key={msg.id}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'baseline',
                gap: '12px',
                padding: '6px 8px',
                backgroundColor: '#060606',
                borderLeft: `2px solid ${activeColor}`,
              }}
            >
              <div style={{ color: activeColor, wordBreak: 'break-word' }}>
                <span style={{ color: '#777777', marginRight: '8px' }}>&lt;{msg.senderHandle}&gt;</span>
                <span>{msg.body}</span>
              </div>
              <span
                style={{
                  color: '#555555',
                  fontSize: '11px',
                  whiteSpace: 'nowrap',
                }}
              >
                {formatRemaining(msg.expiresAt, now)}
              </span>
            </div>
          );
        })}
      </main>

      {/* Terminal Input Bar with Emoji Support */}
      <form
        onSubmit={handleSubmit}
        style={{
          display: 'flex',
          gap: '8px',
          padding: '10px 14px',
          borderTop: '1px solid #1A1A1A',
          backgroundColor: '#050505',
        }}
      >
        <span style={{ color: myTextColor, alignSelf: 'center' }}>&gt;</span>
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Type message or paste emoji 🚀🔥... (RAM-only)"
          style={{
            flex: 1,
            backgroundColor: '#000000',
            color: myTextColor,
            border: '1px solid #222222',
            padding: '8px 10px',
            fontFamily: 'inherit',
            fontSize: '14px',
            outline: 'none',
          }}
        />
        <button
          type="submit"
          style={{
            backgroundColor: '#000000',
            color: '#00FF66',
            border: '1px solid #00FF66',
            padding: '8px 14px',
            fontFamily: 'inherit',
            fontSize: '12px',
            cursor: 'pointer',
          }}
        >
          SEND
        </button>
      </form>
    </div>
  );
};
```

---

### 5.5 Android: RAM-Only State, `FLAG_SECURE`, Per-User Text Color & Embedded VPN Hook (`ZephirChatActivity.kt`)

```kotlin
package com.zephir.app

import android.content.Intent
import android.graphics.Color
import android.net.VpnService
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

data class RamMessage(
    val id: String,
    val isDm: Boolean,
    val isIncoming: Boolean,
    val sender: String,
    val body: String, // Supports full Unicode emojis natively in Compose Text
    val textColorHex: String = "#00FF66",
    val expiresAtMs: Long? = null
)

class ZephirVpnService : VpnService() {
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Hook embedded libtailscale / WireGuard-Go interface here.
        // Configures TUN device, Tailscale pre-auth key, and routes traffic over VPN.
        return START_STICKY
    }
}

class ZephirChatActivity : ComponentActivity() {

    private val vpnPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            if (result.resultCode == RESULT_OK) {
                startService(Intent(this, ZephirVpnService::class.java))
            }
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Block screenshots and recent-app previews for ephemeral privacy
        window.setFlags(
            WindowManager.LayoutParams.FLAG_SECURE,
            WindowManager.LayoutParams.FLAG_SECURE
        )

        VpnService.prepare(this)?.let { prepareIntent ->
            vpnPermissionLauncher.launch(prepareIntent)
        } ?: startService(Intent(this, ZephirVpnService::class.java))

        setContent {
            ZephirTrueBlackScreen(
                onAcknowledgeDmRead = { dmIds ->
                    // Send signed DM_READ_ACK over Tailscale WebSocket; server sets expiresAt = now + 10m
                }
            )
        }
    }
}

fun parseHexColor(hex: String): androidx.compose.ui.graphics.Color {
    return runCatching {
        val parsed = Color.parseColor(hex)
        androidx.compose.ui.graphics.Color(parsed)
    }.getOrElse { androidx.compose.ui.graphics.Color(0xFF00FF66) }
}

@Composable
fun ZephirTrueBlackScreen(
    onAcknowledgeDmRead: (List<String>) -> Unit
) {
    // Strictly in-memory list: never written to Room, SQLite, SharedPreferences, or disk
    val messages = remember { mutableStateListOf<RamMessage>() }
    var draft by remember { mutableStateOf("") }
    var selectedTextColor by remember { mutableStateOf("#00FF66") }
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }

    val colorOptions = listOf("#00FF66", "#7CFF00", "#00E5FF", "#FFB000", "#FF3B5C", "#E5E7EB")

    LaunchedEffect(Unit) {
        while (true) {
            delay(1000L)
            val current = System.currentTimeMillis()
            nowMs = current
            messages.removeAll { msg -> msg.expiresAtMs != null && current >= msg.expiresAtMs }
        }
    }

    LaunchedEffect(messages.size) {
        val unreadIds = messages.filter { it.isDm && it.isIncoming && it.expiresAtMs == null }.map { it.id }
        if (unreadIds.isNotEmpty()) {
            onAcknowledgeDmRead(unreadIds)
        }
    }

    val activeColor = parseHexColor(selectedTextColor)

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(androidx.compose.ui.graphics.Color(0xFF000000))
            .padding(12.dp)
    ) {
        // Per-user color selector bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .border(1.dp, androidx.compose.ui.graphics.Color(0xFF1C1C1C), RoundedCornerShape(2.dp))
                .padding(8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Text(
                text = "COLOR:",
                color = androidx.compose.ui.graphics.Color(0xFF888888),
                fontFamily = FontFamily.Monospace,
                fontSize = 12.sp
            )
            colorOptions.forEach { hex ->
                Box(
                    modifier = Modifier
                        .size(20.dp)
                        .background(parseHexColor(hex))
                        .border(
                            width = if (selectedTextColor == hex) 2.dp else 1.dp,
                            color = if (selectedTextColor == hex)
                                androidx.compose.ui.graphics.Color.White
                            else
                                androidx.compose.ui.graphics.Color(0xFF333333)
                        )
                        .clickable { selectedTextColor = hex }
                )
            }
        }

        Spacer(modifier = Modifier.height(8.dp))

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            items(messages, key = { it.id }) { msg ->
                val msgColor = parseHexColor(msg.textColorHex)
                val timerText = msg.expiresAtMs?.let { exp ->
                    val sec = ((exp - nowMs).coerceAtLeast(0L)) / 1000L
                    "TTL ${sec / 60}m ${sec % 60}s"
                } ?: "UNREAD"

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(androidx.compose.ui.graphics.Color(0xFF070707))
                        .border(1.dp, androidx.compose.ui.graphics.Color(0xFF151515))
                        .padding(8.dp),
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Text(
                        text = "[${msg.sender}] ${msg.body}",
                        color = msgColor,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 14.sp,
                        modifier = Modifier.weight(1f)
                    )
                    Text(
                        text = timerText,
                        color = androidx.compose.ui.graphics.Color(0xFF666666),
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp
                    )
                }
            }
        }

        Spacer(modifier = Modifier.height(8.dp))

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .border(1.dp, androidx.compose.ui.graphics.Color(0xFF222222))
                .padding(8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            BasicTextField(
                value = draft,
                onValueChange = { draft = it },
                cursorBrush = SolidColor(activeColor),
                textStyle = TextStyle(
                    color = activeColor,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 14.sp
                ),
                modifier = Modifier.weight(1f)
            )
            Text(
                text = "SEND",
                color = androidx.compose.ui.graphics.Color(0xFF00FF66),
                fontFamily = FontFamily.Monospace,
                fontSize = 13.sp,
                modifier = Modifier
                    .clickable {
                        if (draft.isNotBlank()) {
                            val now = System.currentTimeMillis()
                            messages.add(
                                RamMessage(
                                    id = "${now}_${messages.size}",
                                    isDm = false,
                                    isIncoming = false,
                                    sender = "you",
                                    body = draft.trim(),
                                    textColorHex = selectedTextColor,
                                    expiresAtMs = now + 600_000L
                                )
                            )
                            draft = ""
                        }
                    }
                    .padding(horizontal = 8.dp, vertical = 4.dp)
            )
        }
    }
}
```