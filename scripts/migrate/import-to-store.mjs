// Step 2 of the Supabase → Upstash migration: load a backup (export-supabase.mjs) into the store, then verify it.
//
//   node scripts/migrate/import-to-store.mjs --target file  [--backup <dir>] [--force]
//   node scripts/migrate/import-to-store.mjs --target redis [--backup <dir>] [--force] [--env-file <file>]
//   node scripts/migrate/import-to-store.mjs --target redis --verify-only
//
// --target file   writes .data/embarksmv2-store.json (local development store)
// --target redis  writes the shared Upstash database (KV_REST_API_URL / KV_REST_API_TOKEN from the environment or
//                 --env-file). Every key is under `embarksmv2:`; only per-key commands are used.
// Without --force the import refuses to run if any embarksmv2 table key already exists.
//
// Transform (the only change to the data): stored public URLs of Supabase Storage objects
//   https://<ref>.supabase.co/storage/v1/object/public/<bucket>/<path>  →  /api/storage/<bucket>/<path>
// Every rewrite is counted in the report; any other "supabase.co" string left in the data is listed.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const arg = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
const target = arg("--target");
if (!["file", "redis"].includes(target)) throw new Error("--target file|redis is required");
const force = argv.includes("--force");
const verifyOnly = argv.includes("--verify-only");

const backups = existsSync(".data/backups") ? readdirSync(".data/backups").filter((d) => d.startsWith("supabase-")).sort() : [];
const BACKUP = arg("--backup") ?? (backups.length ? join(".data/backups", backups.at(-1)) : null);
if (!BACKUP || !existsSync(join(BACKUP, "manifest.json"))) throw new Error("No backup found (run export-supabase.mjs first).");
const manifest = JSON.parse(readFileSync(join(BACKUP, "manifest.json"), "utf8"));
const registry = JSON.parse(readFileSync("server/db/schema.json", "utf8")).tables;

const P = "embarksmv2:";
const BUCKETS = ["logos", "embarksmv2-logos", "podcast-audio"];
const CHUNK = 768 * 1024;
const sha = (b) => createHash("sha256").update(b).digest("hex");

// ---------- store adapters (same layout as server/db/kv.ts + engine.ts + blobs.ts) ----------
function fileStore() {
  const path = process.env.EMBARK_DEV_STORE || ".data/embarksmv2-store.json";
  const data = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  return {
    describe: path,
    async exists(keys) { return keys.filter((k) => data[k] !== undefined).length; },
    async del(key) { delete data[key]; },
    async hset(key, entries) { const h = (data[key] ??= {}); for (const [f, v] of entries) h[f] = v; },
    async set(key, v) { data[key] = String(v); },
    async hgetall(key) { return Object.entries(data[key] ?? {}); },
    async hget(key, f) { return data[key]?.[f] ?? null; },
    async flush() { mkdirSync(".data", { recursive: true }); writeFileSync(path + ".tmp", JSON.stringify(data)); renameSync(path + ".tmp", path); },
  };
}
function redisStore() {
  const envFile = arg("--env-file");
  const env = { ...process.env };
  if (envFile) for (const l of readFileSync(envFile, "utf8").split("\n")) { const m = l.match(/^([A-Z0-9_]+)=(.*)$/); if (m) env[m[1]] = m[2].replace(/^"|"$/g, ""); }
  const url = (env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || "").replace(/\/$/, "");
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("KV_REST_API_URL / KV_REST_API_TOKEN not set");
  const call = async (cmd) => {
    for (const k of cmd[0] === "EXISTS" ? cmd.slice(1) : [cmd[1]]) if (!String(k).startsWith(P)) throw new Error("key outside namespace: " + k);
    if (!["EXISTS", "DEL", "HSET", "SET", "HGETALL", "HGET", "HSCAN"].includes(cmd[0])) throw new Error("command not allowed: " + cmd[0]);
    const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(cmd.map(String)) });
    const j = await res.json();
    if (!res.ok || j.error) throw new Error(`${cmd[0]} ${cmd[1]}: ${j.error ?? res.status}`);
    return j.result;
  };
  return {
    describe: new URL(url).host,
    exists: (keys) => call(["EXISTS", ...keys]),
    del: (key) => call(["DEL", key]),
    async hset(key, entries) {
      let batch = [], bytes = 0;
      for (const [f, v] of entries) {
        if (batch.length && bytes + v.length > 900_000) { await call(["HSET", key, ...batch]); batch = []; bytes = 0; }
        batch.push(f, v); bytes += v.length;
      }
      if (batch.length) await call(["HSET", key, ...batch]);
    },
    set: (key, v) => call(["SET", key, v]),
    async hgetall(key) {
      // HSCAN keeps each response small for large tables.
      const out = []; let cursor = "0";
      do { const [next, flat] = await call(["HSCAN", key, cursor, "COUNT", 200]); for (let i = 0; i < flat.length; i += 2) out.push([flat[i], flat[i + 1]]); cursor = String(next); } while (cursor !== "0");
      return out;
    },
    hget: (key, f) => call(["HGET", key, f]),
    async flush() {},
  };
}
const store = target === "file" ? fileStore() : redisStore();

// ---------- transform ----------
const source = manifest.source.replace(/\/$/, "");
const publicPrefix = `${source}/storage/v1/object/public/`;
const rewrites = {}, leftovers = [];
function transform(value, table, path) {
  if (typeof value === "string") {
    if (value.includes(publicPrefix)) {
      rewrites[table] = (rewrites[table] ?? 0) + value.split(publicPrefix).length - 1;
      value = value.split(publicPrefix).join("/api/storage/");
    }
    if (/supabase\.(co|in)/.test(value)) leftovers.push(`${table}${path}: ${value.slice(0, 120)}`);
    return value;
  }
  if (Array.isArray(value)) return value.map((v, i) => transform(v, table, `${path}[${i}]`));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, transform(v, table, `${path}.${k}`)]));
  return value;
}
const canon = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x));

// ---------- load ----------
const tables = Object.keys(manifest.tables).sort();
const missingInRegistry = tables.filter((t) => !registry[t]);
const missingInBackup = Object.keys(registry).filter((t) => !tables.includes(t));
if (missingInRegistry.length || missingInBackup.length) throw new Error(`schema mismatch — not in registry: ${missingInRegistry}; not in backup: ${missingInBackup}`);

const expected = {};
for (const t of tables) {
  const rows = JSON.parse(readFileSync(join(BACKUP, "tables", `${t}.json`), "utf8"));
  if (rows.length !== manifest.tables[t]) throw new Error(`${t}: backup file has ${rows.length} rows, manifest says ${manifest.tables[t]}`);
  expected[t] = new Map(rows.map((r) => [String(r.id), transform(r, t, `[${r.id}]`)]));
}
const objects = JSON.parse(readFileSync(join(BACKUP, "storage", "objects.json"), "utf8")).filter((o) => BUCKETS.includes(o.bucket));

console.log(`Backup ${BACKUP} → ${target} (${store.describe})`);
if (!verifyOnly) {
  const keys = [...tables.map((t) => `${P}t:${t}`), ...BUCKETS.map((b) => `${P}blob:${b}`)];
  const present = await store.exists(keys);
  if (present && !force) throw new Error(`${present} embarksmv2 keys already exist in the target — re-run with --force to replace them.`);
  for (const t of tables) {
    await store.del(`${P}t:${t}`);
    await store.hset(`${P}t:${t}`, [...expected[t]].map(([id, r]) => [id, JSON.stringify(r)]));
    await store.set(`${P}v:${t}`, Date.now());
    process.stdout.write(`  ${t} ${expected[t].size}\n`);
  }
  for (const b of BUCKETS) await store.del(`${P}blob:${b}`);
  for (const o of objects) {
    const buf = readFileSync(join(BACKUP, "storage", o.bucket, o.path));
    if (sha(buf) !== o.sha256) throw new Error(`backup file damaged: ${o.bucket}/${o.path}`);
    const chunks = Math.max(1, Math.ceil(buf.length / CHUNK));
    const dk = `${P}blobdata:${o.bucket}:${o.path}`;
    await store.del(dk);
    for (let i = 0; i < chunks; i++) await store.hset(dk, [[String(i), buf.subarray(i * CHUNK, (i + 1) * CHUNK).toString("base64")]]);
    const meta = { contentType: o.mimetype || "application/octet-stream", size: buf.length, chunks, etag: o.sha256.slice(0, 32), created_at: o.created_at, updated_at: o.updated_at };
    await store.hset(`${P}blob:${o.bucket}`, [[o.path, JSON.stringify(meta)]]);
  }
  await store.flush();
}

// ---------- verify (read everything back) ----------
const report = { target, store: store.describe, backup: BACKUP, at: new Date().toISOString(), tables: {}, storage: { checked: 0, ok: 0, failures: [] }, rewrites, leftovers };
let failures = 0;
const reread = target === "file" ? fileStore() : store;
for (const t of tables) {
  const got = new Map((await reread.hgetall(`${P}t:${t}`)).map(([id, v]) => [id, JSON.parse(v)]));
  const exp = expected[t];
  const missing = [...exp.keys()].filter((id) => !got.has(id));
  const extra = [...got.keys()].filter((id) => !exp.has(id));
  const differ = [...exp.keys()].filter((id) => got.has(id) && canon(got.get(id)) !== canon(exp.get(id)));
  report.tables[t] = { expected: exp.size, found: got.size, missing: missing.length, extra: extra.length, differ: differ.length };
  if (missing.length || extra.length || differ.length) { failures++; console.log(`  MISMATCH ${t}`, report.tables[t]); }
}
for (const o of objects) {
  report.storage.checked++;
  const meta = JSON.parse((await reread.hget(`${P}blob:${o.bucket}`, o.path)) ?? "null");
  let ok = false;
  if (meta) {
    const parts = [];
    for (let i = 0; i < meta.chunks; i++) parts.push(Buffer.from((await reread.hget(`${P}blobdata:${o.bucket}:${o.path}`, String(i))) ?? "", "base64"));
    ok = sha(Buffer.concat(parts)) === o.sha256;
  }
  if (ok) report.storage.ok++; else { failures++; report.storage.failures.push(`${o.bucket}/${o.path}`); }
}
writeFileSync(join(BACKUP, `verify-${target}.json`), JSON.stringify(report, null, 1));
const rows = Object.values(report.tables).reduce((n, t) => n + t.found, 0);
console.log(`Verified ${tables.length} tables (${rows} rows) and ${report.storage.ok}/${report.storage.checked} files: ${failures ? failures + " FAILURES" : "all identical to the backup"}.`);
console.log(`URL rewrites: ${JSON.stringify(rewrites)}${leftovers.length ? `; other supabase references left: ${leftovers.length} (see report)` : ""}`);
if (failures) process.exit(1);
