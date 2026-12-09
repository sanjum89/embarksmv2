// Step 1 of the Supabase → Upstash migration: a READ-ONLY backup of the live Embark SMV2 database
// (Supabase project bgkahbghmmxhgajtycnr, schema `embarksmv2`). Uses the authenticated Supabase CLI
// (`supabase db query --remote --read-only`), so no API key or password is handled here, and every statement
// runs in a read-only transaction. Nothing in Supabase is changed.
//
//   node scripts/migrate/export-supabase.mjs [--out <dir>]
//
// Writes .data/backups/supabase-<UTC timestamp>/ (gitignored):
//   tables/<table>.json      every row, ordered by id, as Postgres renders it in JSON (same as PostgREST)
//   sql/restore-data.sql     restorable INSERTs (json_populate_recordset) for every table
//   schema/catalog.json      columns, constraints, indexes, triggers, functions, RLS policies, enums
//   storage/objects.json     storage.objects for the app's buckets (expected empty)
//   manifest.json            source, row counts, SHA-256 of every file
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const PROJECT = "bgkahbghmmxhgajtycnr";
const SCHEMA = "embarksmv2";
const argv = process.argv.slice(2);
const OUT = argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : `.data/backups/supabase-${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}`;

function query(sql) {
  const out = execFileSync("supabase", ["db", "query", `--remote=${PROJECT}`, "--read-only", "--output-format", "json", sql], {
    encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(out.slice(out.indexOf("{")));
  if (parsed._tag === "Error") throw new Error(parsed.error?.message ?? "query failed");
  return parsed.rows ?? parsed;
}

const manifest = { source: `https://${PROJECT}.supabase.co`, project: PROJECT, schema: SCHEMA, method: "supabase db query --read-only", startedAt: new Date().toISOString(), tables: {}, files: {} };
const sha = (b) => createHash("sha256").update(b).digest("hex");
function save(rel, content) {
  const p = join(OUT, rel);
  mkdirSync(dirname(p), { recursive: true });
  const buf = Buffer.from(typeof content === "string" ? content : JSON.stringify(content, null, 1));
  writeFileSync(p, buf);
  manifest.files[rel] = { bytes: buf.length, sha256: sha(buf) };
}

// --- catalog (the live schema, for the record and for verifying server/db/schema.json) ---
const tables = query(`select table_name from information_schema.tables where table_schema='${SCHEMA}' and table_type='BASE TABLE' order by 1`).map((r) => r.table_name);
const catalog = {
  tables,
  columns: query(`select table_name, column_name, ordinal_position, data_type, udt_name, is_nullable, column_default from information_schema.columns where table_schema='${SCHEMA}' order by table_name, ordinal_position`),
  constraints: query(`select c.conrelid::regclass::text as table_name, c.conname as name, c.contype as type, pg_get_constraintdef(c.oid) as definition from pg_constraint c join pg_namespace n on n.oid=c.connamespace where n.nspname='${SCHEMA}' order by 1,2`),
  indexes: query(`select tablename as table_name, indexname as name, indexdef as definition from pg_indexes where schemaname='${SCHEMA}' order by 1,2`),
  triggers: query(`select event_object_table as table_name, trigger_name as name, action_timing, event_manipulation, action_statement from information_schema.triggers where trigger_schema='${SCHEMA}' order by 1,2`),
  functions: query(`select p.proname as name, pg_get_functiondef(p.oid) as definition from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='${SCHEMA}' order by 1`),
  policies: query(`select tablename as table_name, policyname as name, cmd, roles::text as roles, qual, with_check from pg_policies where schemaname='${SCHEMA}' order by 1,2`),
  enums: query(`select t.typname as name, array_agg(e.enumlabel order by e.enumsortorder)::text as labels from pg_type t join pg_enum e on e.enumtypid=t.oid join pg_namespace n on n.oid=t.typnamespace where n.nspname='${SCHEMA}' group by 1 order by 1`),
};
save("schema/catalog.json", catalog);

// --- data ---
let restore = `-- Restores the embarksmv2 data exported ${manifest.startedAt} from ${PROJECT}.\n-- Run against a database that already has the embarksmv2 schema (supabase/migrations).\nbegin;\nset session_replication_role = replica; -- skip FK checks/triggers during restore\n`;
for (const t of tables) {
  const [{ data, n }] = query(`select coalesce(json_agg(x order by x.id), '[]'::json) as data, count(*)::int as n from ${SCHEMA}.${t} x`);
  const rows = typeof data === "string" ? JSON.parse(data) : data;
  if (rows.length !== n) throw new Error(`${t}: exported ${rows.length} of ${n} rows`);
  save(`tables/${t}.json`, rows);
  manifest.tables[t] = n;
  if (n) restore += `insert into ${SCHEMA}.${t} select * from json_populate_recordset(null::${SCHEMA}.${t}, $json$${JSON.stringify(rows)}$json$);\n`;
  console.log(`${t.padEnd(36)} ${n}`);
}
restore += "set session_replication_role = origin;\ncommit;\n";
save("sql/restore-data.sql", restore);

// --- storage (the app's buckets) ---
const buckets = query(`select id, name, public, created_at from storage.buckets order by 1`);
const objects = query(`select bucket_id as bucket, name as path, metadata->>'mimetype' as mimetype, (metadata->>'size')::bigint as size, created_at, updated_at from storage.objects order by 1,2`);
save("storage/buckets.json", buckets);
save("storage/objects.json", objects);
if (objects.length) console.log(`WARNING: ${objects.length} storage objects exist — download them before migrating (not expected).`);

manifest.finishedAt = new Date().toISOString();
manifest.totalRows = Object.values(manifest.tables).reduce((a, b) => a + b, 0);
writeFileSync(join(OUT, "manifest.json"), JSON.stringify(manifest, null, 1));
console.log(`${tables.length} tables, ${manifest.totalRows} rows, ${objects.length} storage objects → ${OUT}`);
