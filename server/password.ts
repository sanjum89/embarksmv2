// Server only (Node runtime). Verifies the site password against SITE_PASSWORD_HASH
// (`scrypt:N:r:p:salt:hash`, base64url — written by scripts/set-password.mjs). Same as Acme Embark.
import { scrypt as scryptCb, timingSafeEqual } from "node:crypto";

function scrypt(password: string, salt: Buffer, len: number, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password, salt, len, { N, r, p, maxmem: 256 * N * r }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function verifyPassword(password: string): Promise<boolean> {
  const [scheme, n, r, p, salt, hash] = (process.env.SITE_PASSWORD_HASH ?? "").split(":");
  const N = Number(n), R = Number(r), P = Number(p);
  if (scheme !== "scrypt" || !salt || !hash || !(N >= 16384 && R >= 8 && P >= 1)) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = await scrypt(password.normalize("NFKC"), Buffer.from(salt, "base64url"), expected.length, N, R, P);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Per-instance attempt limiter (as Acme). The long random password is the main defence; this slows guessing.
const attempts = new Map<string, { failures: number; since: number; lockedUntil: number }>();
const WINDOW_MS = 15 * 60 * 1000, MAX_FAILURES = 5, LOCK_MS = 15 * 60 * 1000;

export function lockedSeconds(who: string, now = Date.now()): number {
  const e = attempts.get(who);
  return e && e.lockedUntil > now ? Math.ceil((e.lockedUntil - now) / 1000) : 0;
}

export function recordFailure(who: string, now = Date.now()): void {
  if (attempts.size > 5000) {
    for (const [k, e] of attempts) if (e.since + WINDOW_MS < now && e.lockedUntil < now) attempts.delete(k);
  }
  const e = attempts.get(who);
  const cur = e && e.since + WINDOW_MS > now ? e : { failures: 0, since: now, lockedUntil: 0 };
  cur.failures += 1;
  if (cur.failures >= MAX_FAILURES) cur.lockedUntil = now + LOCK_MS;
  attempts.set(who, cur);
}

export const clearFailures = (who: string) => void attempts.delete(who);
