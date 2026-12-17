// Device-key authentication. No passwords: every device holds an ECDSA P-256
// key pair made in the browser (private key never leaves the device). To
// connect, the device signs a one-time challenge from the server.

import crypto from 'node:crypto';
import { randomToken } from './state.js';

const CHALLENGE_TTL_MS = 60_000;

export function rawP256ToKeyObject(b64url) {
  const raw = Buffer.from(b64url, 'base64url');
  if (raw.length !== 65 || raw[0] !== 0x04) throw new Error('BAD_KEY');
  return crypto.createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: raw.subarray(1, 33).toString('base64url'),
      y: raw.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk',
  });
}

/** Verify a WebCrypto ECDSA-SHA256 signature (r||s, 64 bytes, base64url). */
export function verifySig(signPubB64, message, sigB64) {
  try {
    const key = rawP256ToKeyObject(signPubB64);
    const sig = Buffer.from(String(sigB64), 'base64url');
    if (sig.length !== 64) return false;
    return crypto.verify('sha256', Buffer.from(message), { key, dsaEncoding: 'ieee-p1363' }, sig);
  } catch {
    return false;
  }
}

export class Challenges {
  constructor({ now = () => Date.now() } = {}) {
    this.map = new Map();
    this.now = now;
  }

  issue() {
    this.prune();
    if (this.map.size > 10_000) throw new Error('BUSY');
    const nonce = randomToken(24);
    this.map.set(nonce, this.now() + CHALLENGE_TTL_MS);
    return nonce;
  }

  /** One-time use. */
  consume(nonce) {
    const exp = this.map.get(nonce);
    if (!exp) return false;
    this.map.delete(nonce);
    return exp > this.now();
  }

  prune() {
    const now = this.now();
    for (const [n, exp] of this.map) if (exp <= now) this.map.delete(n);
  }
}

export const authMessage = (nonce) => `zephir-auth:${nonce}`;
