import { createHmac } from "crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * Strip noise, extract `secret` from otpauth:// URIs, normalize RFC 4648 Base32 (A–Z2–7).
 */
export function normalizeGoogleWorkspaceMfaSecret(raw: string): string {
  const t = raw.trim();
  if (t.toLowerCase().startsWith("otpauth://")) {
    try {
      const u = new URL(t);
      const s = u.searchParams.get("secret");
      if (s) return scrubBase32(s);
    } catch {
      /* use whole string */
    }
  }
  return scrubBase32(t);
}

function scrubBase32(s: string): string {
  return s.replace(/[\s-]/g, "").replace(/=+/g, "").toUpperCase();
}

/** Decode RFC 4648 Base32 into key bytes (no minimum length; Okta/Google may use &lt; 128-bit keys). */
export function base32ToBuffer(secret: string): Buffer {
  const s = scrubBase32(secret);
  if (!s.length) throw new Error("MFA secret is empty after normalization");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(s[i]!);
    if (idx === -1) {
      throw new Error(`Invalid base32 character in MFA secret: ${s[i]}`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/**
 * RFC 6238 TOTP: HMAC-SHA1, 6 digits, 30s step (Google Authenticator / Okta default).
 */
export function generateTotpRfc6238(
  secretBytes: Buffer,
  timeMs: number = Date.now(),
  digits: number = 6,
  period: number = 30
): string {
  const counter = Math.floor(timeMs / 1000 / period);
  const buf = Buffer.allocUnsafe(8);
  buf.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = createHmac("sha1", secretBytes).update(buf).digest();
  const offset = hmac[hmac.length - 1]! & 0xf;
  const bin =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  const mod = 10 ** digits;
  return (bin % mod).toString().padStart(digits, "0");
}

export function generateTotpFromNormalizedBase32(normalizedBase32: string): string {
  return generateTotpRfc6238(base32ToBuffer(normalizedBase32));
}
