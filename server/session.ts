// Site-password session cookie (same scheme as Acme Embark: HMAC-SHA256 signed `payload.signature`).
// Web Crypto only, so the same code runs in Vercel Routing Middleware (Edge), Vercel Functions (Node)
// and the Vite dev server.
//
// SESSION_SECRET (≥32 chars) signs the cookie; rotating it signs every visitor out.
// SITE_PASSWORD_HASH holds `scrypt:N:r:p:salt:hash` (base64url) from scripts/set-password.mjs.

export const SESSION_SECONDS = 60 * 60 * 24 * 7;
const BASE_COOKIE = "embark_session";

// `__Host-` (Secure, Path=/, no Domain) whenever the request arrived over HTTPS (Vercel);
// plain name on http://localhost where Secure cookies are not stored.
export const isHttps = (request: Request) => new URL(request.url).protocol === "https:";
export const cookieName = (request: Request) => (isHttps(request) ? "__Host-" : "") + BASE_COOKIE;

const enc = new TextEncoder();

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(value: string): string {
  const pad = value.length % 4 ? "=".repeat(4 - (value.length % 4)) : "";
  return atob(value.replace(/-/g, "+").replace(/_/g, "/") + pad);
}

function secret(): string | null {
  const v = process.env.SESSION_SECRET;
  return v && v.length >= 32 ? v : null;
}

export function isConfigured(): boolean {
  return !!secret() && (process.env.SITE_PASSWORD_HASH ?? "").startsWith("scrypt:");
}

async function hmac(payload: string, key: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", k, enc.encode(payload)));
}

export async function createSession(now = Date.now()): Promise<string> {
  const key = secret();
  if (!key) throw new Error("SESSION_SECRET is not configured");
  const iat = Math.floor(now / 1000);
  const n = b64url(crypto.getRandomValues(new Uint8Array(12)));
  const payload = b64url(enc.encode(JSON.stringify({ v: 1, iat, exp: iat + SESSION_SECONDS, n })));
  return `${payload}.${await hmac(payload, key)}`;
}

export async function verifySession(token: string | undefined | null, now = Date.now()): Promise<boolean> {
  const key = secret();
  if (!key || !token || token.length > 512) return false;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
  const expected = await hmac(parts[0], key);
  if (expected.length !== parts[1].length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ parts[1].charCodeAt(i);
  if (diff !== 0) return false;
  try {
    const { v, exp } = JSON.parse(fromB64url(parts[0])) as { v?: number; exp?: number };
    return v === 1 && typeof exp === "number" && exp * 1000 > now;
  } catch {
    return false;
  }
}

export function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export const hasValidSession = (request: Request) => verifySession(readCookie(request, cookieName(request)));

export function sessionCookieHeader(request: Request, value: string, maxAge: number): string {
  const secure = isHttps(request) ? "; Secure" : "";
  return `${cookieName(request)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}
