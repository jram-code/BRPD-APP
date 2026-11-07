// =============================================================================
// BRPD <-> Virtual PD bridge — HMAC request signing.
//
// THIS FILE IS SHARED. A copy (same code; only these two lines differ) lives in Virtual PD at
// lib/integrations/brpd/signature.ts. Server-side only (Node crypto).
//
// Header:  x-bridge-signature: t=<unix seconds>,v1=<hex>[,v1=<hex>]
// Signed:  HMAC-SHA256(secret, `${t}.${rawBody}`)
//
// The receiver accepts the message when ANY v1 matches ANY secret it holds and
// t is within five minutes of its clock. During a secret rotation the sender
// signs with both the new and the previous secret, and the receiver accepts
// both, so neither side has to switch at the same moment.
// =============================================================================
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

export const SIGNATURE_TOLERANCE_SECONDS = 300;

function hmac(secret: string, timestamp: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex');
}

/** Build the signature header. `secrets` = current first, then any still-valid previous one. */
export function signBody(rawBody: string, secrets: string[], nowMs: number = Date.now()): string {
  const live = secrets.filter(Boolean);
  if (!live.length) throw new Error('No signing secret configured');
  const t = Math.floor(nowMs / 1000);
  return [`t=${t}`, ...live.map((s) => `v1=${hmac(s, t, rawBody)}`)].join(',');
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };

export function verifySignature(
  rawBody: string,
  header: string | null | undefined,
  secrets: string[],
  nowMs: number = Date.now(),
): VerifyResult {
  if (!header) return { ok: false, reason: 'missing signature' };
  const live = secrets.filter(Boolean);
  if (!live.length) return { ok: false, reason: 'no secret configured' };

  let t = NaN;
  const sigs: string[] = [];
  for (const part of header.split(',')) {
    const [k, v] = part.trim().split('=', 2);
    if (k === 't') t = Number(v);
    else if (k === 'v1' && v && /^[0-9a-f]{64}$/i.test(v)) sigs.push(v.toLowerCase());
  }
  if (!Number.isInteger(t)) return { ok: false, reason: 'missing timestamp' };
  if (Math.abs(nowMs / 1000 - t) > SIGNATURE_TOLERANCE_SECONDS) return { ok: false, reason: 'timestamp outside tolerance' };
  if (!sigs.length) return { ok: false, reason: 'missing v1 signature' };

  for (const secret of live) {
    const expected = Buffer.from(hmac(secret, t, rawBody), 'hex');
    for (const sig of sigs) {
      const got = Buffer.from(sig, 'hex');
      if (got.length === expected.length && timingSafeEqual(got, expected)) return { ok: true };
    }
  }
  return { ok: false, reason: 'signature mismatch' };
}

/** A new link secret: 32 random bytes, base64url, with a recognisable prefix. */
export function generateSecret(): string {
  return `brpdsec_${randomBytes(32).toString('base64url')}`;
}

/** Last four characters, for showing which secret is set without revealing it. */
export function secretHint(secret: string | null | undefined): string | null {
  return secret ? `…${secret.slice(-4)}` : null;
}
