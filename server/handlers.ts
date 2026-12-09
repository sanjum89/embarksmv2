// Web-standard (Request → Response) handlers shared by the Vercel Functions in /api and the Vite dev server.
//   /login                 GET page, POST password (Acme Embark's flow: server-rendered, no app assets)
//   /logout                GET/POST clears the site session
//   /api/session           GET 204 when the site session is valid (gate answers 401 otherwise)
//   /api/db, /api/fn/<name>, /api/storage/<bucket>/<path>   see server/api.ts
import { clearFailures, lockedSeconds, recordFailure, verifyPassword } from "./password.js";
import { SESSION_SECONDS, createSession, hasValidSession, isConfigured, sessionCookieHeader } from "./session.js";

const SITE_TITLE = "Cornerstone Embark";

const messages: Record<string, string> = {
  incorrect: "That password is not correct.",
  locked: "Too many attempts. Please wait 15 minutes and try again.",
  config: "Access is not configured for this site.",
};

const pageHeaders = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Robots-Tag": "noindex, nofollow",
};

const esc = (v: string) =>
  String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);

const page = (message = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><meta name="robots" content="noindex,nofollow"><title>${esc(SITE_TITLE)}</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;background:#f5f6f8;color:#111827;font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}
main{position:relative;isolation:isolate;overflow:hidden;width:min(420px,100%);background:#fff;border:1px solid #e2e4e9;border-radius:20px;padding:40px 36px 32px;box-shadow:0 10px 30px rgba(17,24,39,.06)}
main:before{content:"";position:absolute;z-index:-1;right:-120px;top:-150px;width:360px;height:260px;border-radius:50%;background:linear-gradient(90deg,rgba(37,99,235,.32),rgba(124,58,237,.28));filter:blur(56px);opacity:.5;pointer-events:none}
img{display:block;width:40px;height:40px;margin-bottom:24px}
h1{font-size:22px;line-height:1.25;margin:0 0 8px}p{margin:0 0 24px;color:#4b5563;font-size:14px}
label{display:block;font-size:13px;font-weight:600;margin-bottom:8px}input{width:100%;min-height:46px;padding:11px 16px;border:1px solid #9ca3af;border-radius:10px;background:#fff;color:inherit;font:inherit}input:focus{outline:2px solid #2563eb;outline-offset:2px}
button{width:100%;min-height:46px;margin-top:18px;padding:12px 18px;border:1px solid #111827;border-radius:10px;background:#111827;color:#fff;font:600 14px/1.2 inherit;cursor:pointer}button:hover{background:#374151;border-color:#374151}button:focus-visible{outline:2px solid #2563eb;outline-offset:3px}
.error{margin:12px 0 0;color:#b42318;font-size:13px}small{display:block;margin-top:22px;color:#6b7280;font-size:12px}
@media(prefers-color-scheme:dark){body{background:#0b0f19;color:#f9fafb}main{background:#111827;border-color:#273043;box-shadow:none}p{color:#d1d5db}input{background:#0b0f19;border-color:#4b5563}input:focus{outline-color:#93c5fd}button{background:#f9fafb;border-color:#f9fafb;color:#111827}button:hover{background:#e5e7eb;border-color:#e5e7eb}.error{color:#fda29b}small{color:#9ca3af}}
</style></head><body><main><img src="/favicon.svg" alt=""><h1>${esc(SITE_TITLE)}</h1><p>This site is private. Enter the access password to continue.</p>
<form method="post" action="/login"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required maxlength="256" autofocus${message ? ' aria-describedby="error"' : ""}>${message ? `<p class="error" id="error" role="alert">${message}</p>` : ""}<button type="submit">Continue</button></form>
<small>Demonstration environment. Data is synthetic and workflows are illustrative.</small></main></body></html>`;

const render = (message = "", status = 200) => new Response(page(message), { status, headers: pageHeaders });
const redirect = (request: Request, path: string, extra: Record<string, string> = {}) =>
  new Response(null, { status: 303, headers: { "Cache-Control": "no-store", Location: new URL(path, request.url).toString(), ...extra } });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

const sameOrigin = (request: Request) => {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === (request.headers.get("x-forwarded-host") ?? request.headers.get("host"));
  } catch {
    return false;
  }
};
const clientId = (request: Request) =>
  request.headers.get("x-real-ip") || request.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";

export async function loginGet(request: Request): Promise<Response> {
  if (await hasValidSession(request)) return redirect(request, "/");
  if (!isConfigured()) return render(messages.config, 503);
  return render(messages[new URL(request.url).searchParams.get("e") ?? ""] ?? "");
}

export async function loginPost(request: Request): Promise<Response> {
  if (!isConfigured()) return render(messages.config, 503);
  if (!sameOrigin(request)) return new Response(null, { status: 403 });
  const who = clientId(request);
  if (lockedSeconds(who)) return redirect(request, "/login?e=locked");
  let password = "";
  try {
    const value = (await request.formData()).get("password");
    password = typeof value === "string" ? value.slice(0, 256) : "";
  } catch {
    /* An unreadable form counts as a failed attempt. */
  }
  if (!password || !(await verifyPassword(password))) {
    recordFailure(who);
    await new Promise((r) => setTimeout(r, 400 + Math.random() * 400));
    return redirect(request, "/login?e=" + (lockedSeconds(who) ? "locked" : "incorrect"));
  }
  clearFailures(who);
  return redirect(request, "/", { "Set-Cookie": sessionCookieHeader(request, await createSession(), SESSION_SECONDS) });
}

export async function logout(request: Request): Promise<Response> {
  if (request.method === "POST" && !sameOrigin(request)) return new Response(null, { status: 403 });
  return redirect(request, "/login", { "Set-Cookie": sessionCookieHeader(request, "", 0) });
}

export async function sessionStatus(request: Request): Promise<Response> {
  return (await hasValidSession(request)) ? new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } }) : json({ error: "Not signed in" }, 401);
}

/** Dispatcher for the Vite dev server (production routes via /api files + vercel.json rewrites). */
export async function route(request: Request): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const m = request.method;
  if (pathname === "/login") return m === "POST" ? loginPost(request) : m === "GET" || m === "HEAD" ? loginGet(request) : null;
  if (pathname === "/logout") return logout(request);
  if (pathname === "/api/session" && m === "GET") return sessionStatus(request);
  if (pathname === "/api/db") return (await import("./api.js")).dbHandler(request);
  if (pathname.startsWith("/api/fn/")) { const a = await import("./api.js"); return a.fnHandler(request, a.parseFnName(new URL(request.url))); }
  if (pathname.startsWith("/api/storage/")) { const a = await import("./api.js"); const { bucket, path } = a.parseStoragePath(new URL(request.url)); return a.storageHandler(request, bucket, path); }
  return null;
}
