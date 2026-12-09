// @vitest-environment node
import { randomBytes, scryptSync } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { gate } from "../../server/gate";
import { loginPost } from "../../server/handlers";
import { dbHandler } from "../../server/api";
import { createSession, verifySession, SESSION_SECONDS } from "../../server/session";

const PASSWORD = "test-pass-word-1234";

beforeAll(() => {
  const salt = randomBytes(16);
  const hash = scryptSync(PASSWORD, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 256 * 16384 * 8 });
  process.env.SITE_PASSWORD_HASH = ["scrypt", 16384, 8, 1, salt.toString("base64url"), hash.toString("base64url")].join(":");
  process.env.SESSION_SECRET = randomBytes(32).toString("base64url");
});

const req = (path: string, init: RequestInit & { cookie?: string } = {}) => {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  return new Request("https://example.test" + path, { ...init, headers });
};
const form = (password: string, ip: string) =>
  req("/login", { method: "POST", body: new URLSearchParams({ password }), headers: { "x-real-ip": ip, "content-type": "application/x-www-form-urlencoded" } });

describe("session tokens", () => {
  it("accepts its own token and rejects tampered or expired ones", async () => {
    const t = await createSession();
    expect(await verifySession(t)).toBe(true);
    expect(await verifySession(t.slice(0, -2) + "xx")).toBe(false);
    expect(await verifySession(t, Date.now() + (SESSION_SECONDS + 1) * 1000)).toBe(false);
    expect(await verifySession(undefined)).toBe(false);
  });
});

describe("gate", () => {
  it("redirects documents to /login and rejects APIs and assets without a session", async () => {
    expect((await gate(req("/my-360", { headers: { accept: "text/html" } })))?.status).toBe(303);
    expect((await gate(req("/api/db", { method: "POST" })))?.status).toBe(401);
    expect((await gate(req("/assets/index.js")))?.status).toBe(401);
    expect(await gate(req("/login"))).toBeNull();
  });
  it("lets a valid __Host- session through", async () => {
    const cookie = `__Host-embark_session=${await createSession()}`;
    expect(await gate(req("/my-360", { cookie }))).toBeNull();
    expect(await gate(req("/api/session", { cookie }))).toBeNull();
  });
});

describe("login", () => {
  it("rejects a wrong password and sets a secure HttpOnly cookie for the right one", async () => {
    const bad = await loginPost(form("nope", "1.1.1.1"));
    expect(bad.headers.get("location")).toContain("/login?e=incorrect");
    const ok = await loginPost(form(PASSWORD, "1.1.1.2"));
    const cookie = ok.headers.get("set-cookie") ?? "";
    expect(ok.headers.get("location")).toBe("https://example.test/");
    expect(cookie).toMatch(/^__Host-embark_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=604800; Secure$/);
  });
  it("locks out after 5 failures, even for the right password", async () => {
    for (let i = 0; i < 5; i++) await loginPost(form("nope", "2.2.2.2"));
    expect((await loginPost(form(PASSWORD, "2.2.2.2"))).headers.get("location")).toContain("e=locked");
  }, 20000);
  it("rejects cross-origin posts", async () => {
    const r = form(PASSWORD, "3.3.3.3");
    r.headers.set("origin", "https://evil.test");
    r.headers.set("host", "example.test");
    expect((await loginPost(r)).status).toBe(403);
  });
});

describe("data API", () => {
  it("refuses without a site session, and without the data header even with one", async () => {
    expect((await dbHandler(req("/api/db", { method: "POST", body: "{}" }))).status).toBe(401);
    const cookie = `__Host-embark_session=${await createSession()}`;
    expect((await dbHandler(req("/api/db", { method: "POST", body: "{}", cookie }))).status).toBe(403);
  });
});
