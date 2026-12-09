// End-to-end browser check (headless system Chrome over the DevTools protocol; no test framework), in the style
// of Acme Embark's scripts/browser harness. Fresh profile = an incognito-like visitor.
//
//   SITE_PASSWORD=... node scripts/browser/check.mjs --base https://embarksmv2.vercel.app [--write-test]
//
// Checks: password required on first visit; deep links redirect to /login; wrong password rejected; right password
// opens the app with all accounts; reload keeps the session; account switching through the sidebar switcher; every
// main route renders without errors or failed API calls; no request ever goes to Supabase; (--write-test) a row
// written through the app's data API survives a reload and is then removed; logout ends access to pages and APIs.
// Screenshots go to .data/screens/.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

const argv = process.argv.slice(2);
const BASE = (argv.includes("--base") ? argv[argv.indexOf("--base") + 1] : "http://localhost:8099").replace(/\/$/, "");
const PASSWORD = process.env.SITE_PASSWORD;
if (!PASSWORD) throw new Error("Set SITE_PASSWORD");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = ".data/screens";
mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };

const port = await new Promise((res) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const profile = mkdtempSync(join(tmpdir(), "embark-chrome-"));
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--window-size=1440,900", "--autoplay-policy=no-user-gesture-required", "about:blank"], { stdio: "ignore", detached: true });

let ws, seq = 0;
const pending = new Map(), listeners = [];
async function connect() {
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === "page");
      if (page) { ws = new WebSocket(page.webSocketDebuggerUrl); break; }
    } catch {}
    await sleep(200);
  }
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
    else listeners.forEach((l) => l(m));
  };
}
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); setTimeout(() => pending.has(id) && (pending.delete(id), rej(new Error(`timeout ${method}`))), 30000); });
const evaluate = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
const waitFor = async (expression, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { try { const v = await evaluate(expression); if (v) return v; } catch {} await sleep(250); } return null; };
async function goto(path) {
  const loaded = new Promise((r) => { const l = (m) => { if (m.method === "Page.loadEventFired") { listeners.splice(listeners.indexOf(l), 1); r(); } }; listeners.push(l); });
  await send("Page.navigate", { url: BASE + path });
  await Promise.race([loaded, sleep(30000)]);
}
const shot = async (name) => { const { data } = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, "base64")); };
const path = () => evaluate("location.pathname + location.search");

// Network/console bookkeeping
const supabaseRequests = [], apiFailures = [], consoleErrors = [];
let phase = "start";
listeners.push((m) => {
  if (m.method === "Network.requestWillBeSent" && /supabase\.(co|in)/.test(m.params.request.url)) supabaseRequests.push(m.params.request.url);
  if (m.method === "Network.responseReceived") {
    const { url, status } = m.params.response;
    if (url.startsWith(BASE + "/api/") && status >= 400 && !url.endsWith("/api/session")) apiFailures.push(`${phase}: ${status} ${url.slice(BASE.length)}`);
  }
  if (m.method === "Runtime.exceptionThrown") consoleErrors.push(`${phase}: ${m.params.exceptionDetails.exception?.description?.split("\n")[0] ?? m.params.exceptionDetails.text}`);
  if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") consoleErrors.push(`${phase}: ${m.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 200)}`);
});

const dbQuery = (queries) => `fetch("/api/db",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json","X-Embark-Data":"1"},body:JSON.stringify({queries:${JSON.stringify(queries)}})}).then(async r=>({status:r.status, body: r.ok ? await r.json() : null}))`;

try {
  await connect();
  await send("Page.enable"); await send("Runtime.enable"); await send("Network.enable");
  // Protected preview deployments: Vercel's automation bypass header (value from the environment, never logged).
  if (process.env.VERCEL_BYPASS) await send("Network.setExtraHTTPHeaders", { headers: { "x-vercel-protection-bypass": process.env.VERCEL_BYPASS } });

  // 1. Fresh visitor: password required; deep link redirects to /login
  phase = "unauthenticated";
  await goto("/");
  check("Opening the app requires a password", (await path()).startsWith("/login") && (await evaluate("!!document.querySelector('input[type=password]')")));
  await goto("/team/deep-research");
  check("Direct access to an internal URL redirects to /login", (await path()).startsWith("/login"), await path());
  // (The login page's CSP blocks in-page fetch, so probe without cookies from here.)
  const bp = process.env.VERCEL_BYPASS ? { "x-vercel-protection-bypass": process.env.VERCEL_BYPASS } : {};
  const apiStatus = (await fetch(BASE + "/api/db", { method: "POST", headers: { ...bp, "Content-Type": "application/json", "X-Embark-Data": "1" }, body: "{}" })).status;
  const assetPath = BASE.includes("localhost") ? "/src/main.tsx" : "/assets/index.js";
  const bundle = (await fetch(BASE + assetPath, { redirect: "manual", headers: bp })).status;
  check("Unauthenticated API request is rejected", apiStatus === 401, `POST /api/db → ${apiStatus}`);
  check("Unauthenticated asset request is rejected", bundle === 401 || bundle === 404 || bundle === 303, `→ ${bundle}`);
  await shot("01-login");

  // 2. Wrong password
  const submit = (pw) => evaluate(`(()=>{const i=document.querySelector('input[type=password]');i.value=${JSON.stringify(pw)};i.form.submit();return true})()`);
  await submit("definitely-wrong-password");
  await waitFor("location.search.includes('e=')", 10000);
  const err = await evaluate("document.querySelector('[role=alert]')?.textContent ?? ''");
  check("Incorrect password is rejected", (await path()).includes("e=incorrect") && /not correct/i.test(err), err);

  // 3. Correct password → app with all accounts
  phase = "login";
  await submit(PASSWORD);
  const inApp = await waitFor("location.pathname !== '/login' && document.querySelectorAll('nav a, aside a').length > 3", 45000);
  check("Correct password opens the app", !!inApp, await path());
  await sleep(3000);
  await shot("02-home");
  const accts = await evaluate(dbQuery([{ table: "accounts", action: "select", columns: "id,name" }]));
  const names = (accts.body?.results?.[0]?.data ?? []).map((a) => a.name).sort();
  check("All accounts are available", names.length === 4, names.join(", "));

  // 4. Reload keeps the session
  phase = "reload";
  await goto("/");
  check("Refreshing keeps the authenticated session", !!(await waitFor("location.pathname !== '/login' && document.querySelectorAll('nav a, aside a').length > 3", 45000)), await path());

  // 5. Account switching through the sidebar
  phase = "switch";
  const switchTo = async (target) => {
    const findSwitcher = `[...document.querySelectorAll('button')].find(b=>b.querySelector('svg.lucide-chevron-down')&&b.querySelector('img'))`;
    if (!(await evaluate(`!!${findSwitcher}`))) {
      // Collapsed sidebar: the brand logo expands it.
      await evaluate(`(()=>{const d=[...document.querySelectorAll('div.cursor-pointer')].find(d=>d.querySelector('img'));d?.click();return !!d})()`);
      await waitFor(`!!${findSwitcher}`, 5000);
    }
    const opened = await evaluate(`(()=>{const b=${findSwitcher};if(!b)return false;b.click();return true})()`);
    if (!opened) return "switcher not found";
    const clicked = await waitFor(`(()=>{const b=[...document.querySelectorAll('[role=dialog] button, [data-radix-popper-content-wrapper] button')].find(b=>b.textContent.trim()===${JSON.stringify(target)});if(!b)return false;b.click();return true})()`, 8000);
    if (!clicked) return "account not listed";
    await sleep(1500);
    await waitFor("!document.body.innerText.includes('Switching accounts')", 30000);
    await sleep(2500);
    return null;
  };
  const before = await evaluate("localStorage.getItem('activeAccountId')");
  for (const target of ["UBS", "Pinnacle Capital", "Rathbones"]) {
    const problem = await switchTo(target);
    const shown = await evaluate(`[...document.querySelectorAll('button span')].some(s=>s.textContent.trim()===${JSON.stringify(target)})`);
    const id = await evaluate("localStorage.getItem('activeAccountId')");
    check(`Switch account to ${target}`, !problem && shown, problem ?? `active ${id}`);
    await shot(`03-account-${target.replace(/\W+/g, "-").toLowerCase()}`);
  }
  check("Account selection changed during switching", before !== (await evaluate("localStorage.getItem('activeAccountId')")));

  // 6. Main routes render with live data, no errors, no failed API calls
  const routes = ["/", "/my-360", "/chat", "/role-play-bank", "/team", "/manager", "/manager/cohorts", "/cohort", "/action-centre", "/admin", "/settings", "/team/deep-research", "/my-inbox", "/team-dashboard", "/dashboard"];
  for (const r of routes) {
    phase = `route ${r}`;
    const errsBefore = consoleErrors.length, apiBefore = apiFailures.length;
    await goto(r);
    const t0 = Date.now();
    await waitFor("document.querySelectorAll('nav a, aside a').length > 3", 30000);
    await sleep(1000);
    await waitFor("!/Loading/i.test(document.querySelector('main')?.innerText ?? '') && !document.querySelector('main .animate-spin')", 30000);
    const loadMs = Date.now() - t0;
    await sleep(1500);
    const text = await evaluate("document.querySelector('main')?.innerText?.trim().length ?? 0");
    const crashed = await evaluate("/something went wrong|unexpected application error/i.test(document.body.innerText)");
    await shot(`04-route${r.replace(/\//g, "_") || "_root"}`);
    const newErr = consoleErrors.slice(errsBefore), newApi = apiFailures.slice(apiBefore);
    check(`Route ${r} renders`, text > 40 && !crashed && !newApi.length, `${(loadMs / 1000).toFixed(1)}s, ${text} chars${newApi.length ? "; API failures: " + newApi.join(" | ") : ""}${newErr.length ? "; console errors: " + newErr.length : ""}`);
  }

  // 7. Persistence: a row written through the data API survives a reload, then is removed
  if (argv.includes("--write-test")) {
    phase = "persistence";
    const marker = `browser-check-${Date.now()}`;
    const accountId = (accts.body?.results?.[0]?.data ?? []).find((a) => a.name === "Rathbones")?.id;
    const ins = await evaluate(dbQuery([{ table: "reflection_requests", action: "insert", values: { account_id: accountId, manager_employee_id: "browser-check", custom_message: marker }, returning: true, columns: "id", single: true }]));
    const id = ins.body?.results?.[0]?.data?.id;
    await goto("/");
    await waitFor("document.querySelectorAll('nav a, aside a').length > 3", 30000);
    const read = await evaluate(dbQuery([{ table: "reflection_requests", action: "select", columns: "id,custom_message", filters: [{ col: "id", op: "eq", value: id }], maybeSingle: true }]));
    check("A write persists across reload", read.body?.results?.[0]?.data?.custom_message === marker, ins.body?.results?.[0]?.error?.message ?? "");
    const del = await evaluate(dbQuery([{ table: "reflection_requests", action: "delete", filters: [{ col: "id", op: "eq", value: id }], returning: true, columns: "id" }]));
    check("Test row removed", del.body?.results?.[0]?.data?.length === 1);
  }

  // 8. Logout
  phase = "logout";
  await goto("/logout");
  check("Logging out returns to the login page", (await path()).startsWith("/login"));
  await goto("/my-360");
  check("After logout, internal pages redirect to /login", (await path()).startsWith("/login"));
  const cookies = (await send("Network.getCookies", { urls: [BASE] })).cookies.filter((c) => c.name.includes("embark_session"));
  await goto("/api/session");
  const body = await evaluate("document.body.innerText");
  check("After logout, the API rejects requests", cookies.length === 0 && /Not signed in/.test(body), `session cookies left: ${cookies.length}; /api/session → ${body.slice(0, 40)}`);

  check("No request went to Supabase", supabaseRequests.length === 0, supabaseRequests.slice(0, 3).join(", "));
} catch (e) {
  check("Run completed", false, e.message);
} finally {
  try { ws?.close(); } catch {}
  try { process.kill(-chrome.pid, "SIGKILL"); } catch {}
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
writeFileSync(join(SHOTS, "report.json"), JSON.stringify({ base: BASE, at: new Date().toISOString(), results, consoleErrors, apiFailures, supabaseRequests }, null, 1));
console.log(`\n${results.length - failed.length}/${results.length} passed. Console errors: ${consoleErrors.length}. Report: ${SHOTS}/report.json`);
process.exit(failed.length ? 1 : 0);
