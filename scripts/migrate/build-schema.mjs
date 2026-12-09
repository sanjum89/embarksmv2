// Builds server/db/schema.json — the table registry the Redis data layer enforces (primary keys, column
// defaults, unique constraints including partial ones, foreign keys with ON DELETE behaviour, timestamp
// columns) — from the Supabase migrations in supabase/migrations (applied in filename order).
//
//   node scripts/migrate/build-schema.mjs            write server/db/schema.json
//   node scripts/migrate/build-schema.mjs --check    also compare with a PostgREST OpenAPI dump if present
//                                                    (.data/schema/openapi.json, written by export-supabase.mjs)
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";

const DIR = "supabase/migrations";
const S = "embarksmv2";
const sql = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort()
  .map((f) => readFileSync(`${DIR}/${f}`, "utf8")).join("\n;\n")
  .replace(/--[^\n]*/g, " ");

// Split on top-level separators, respecting parentheses, quotes and $$ bodies.
function splitTop(text, sep) {
  const out = []; let depth = 0, cur = "", q = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { cur += c; if (text.startsWith(q, i)) { if (q.length > 1) { cur += text.slice(i + 1, i + q.length); i += q.length - 1; } q = null; } continue; }
    if (text.startsWith("$$", i)) { q = "$$"; cur += "$$"; i++; continue; }
    if (c === "'") { q = "'"; cur += c; continue; }
    if (c === "(" || c === "[") depth++; else if (c === ")" || c === "]") depth--;
    if (c === sep && depth === 0) { out.push(cur); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

const NO_UPDATED_AT_TRIGGER = new Set(["agent_one_events", "mentor_assignments", "super_agent_conversations"]);
const tables = {};
const indexes = {}; // name -> {table, cols, where}
const warnings = [];
const ident = (s) => s.replace(/"/g, "").replace(new RegExp(`^${S}\\.`), "").trim();
const cols = (s) => s.split(",").map((c) => ident(c.trim().split(/\s+/)[0])).filter(Boolean);

function parseDefault(expr, type) {
  const e = expr.trim().replace(/\s+/g, " ").replace(/\s*::\s*/g, "::").replace(/\s*\(\s*/g, "(").replace(/\s*\)/g, ")").replace(/\[\s*/g, "[").replace(/\s*\]/g, "]").replace(/,\s*/g, ", ");
  if (/^gen_random_uuid\(\)$/i.test(e) || /^uuid_generate_v4\(\)$/i.test(e)) return { kind: "uuid" };
  if (/^(now\(\)|current_timestamp|timezone\('utc'(::text)?, ?now\(\)\))$/i.test(e)) return { kind: "now" };
  if (/^current_date$/i.test(e)) return { kind: "today" };
  if (/^null$/i.test(e)) return null;
  if (/^(true|false)$/i.test(e)) return { kind: "value", value: e.toLowerCase() === "true" };
  if (/^-?\d+(\.\d+)?$/.test(e)) return { kind: "value", value: Number(e) };
  const m = e.match(/^'((?:[^']|'')*)'(::[\w\s\[\]."]+)?$/);
  if (m) {
    const raw = m[1].replace(/''/g, "'");
    const cast = (m[2] || "").toLowerCase();
    if (cast.includes("json") || /json/.test(type)) return { kind: "value", value: JSON.parse(raw) };
    if (type.endsWith("[]") || cast.includes("[]")) {
      if (raw === "{}") return { kind: "value", value: [] };
      return { kind: "value", value: raw.replace(/^\{|\}$/g, "").split(",").map((x) => x.replace(/^"|"$/g, "")) };
    }
    if (/^(int|integer|bigint|smallint|numeric|real|double)/.test(type)) return { kind: "value", value: Number(raw) };
    return { kind: "value", value: raw };
  }
  if (/^array\[\]::/i.test(e)) return { kind: "value", value: [] };
  const arr = e.match(/^array\[(.*)\](::[\w\[\]]+)?$/i);
  if (arr) return { kind: "value", value: arr[1].split(/,\s*/).map((x) => x.replace(/::\w+$/, "").replace(/^'|'$/g, "")) };
  warnings.push(`unparsed default: ${e} (${type})`);
  return { kind: "unknown", expr: e };
}

const KEYWORDS = /^(not|null|default|primary|references|unique|check|constraint|generated|collate)$/i;
function addColumn(t, def) {
  const tokens = def.match(/'(?:[^']|'')*'|\([^()]*(?:\([^()]*\)[^()]*)*\)|[^\s(]+(?:\([^()]*\))?|\S/g) || [];
  const name = ident(tokens[0]);
  let i = 1; const typeParts = [];
  while (i < tokens.length && !KEYWORDS.test(tokens[i])) typeParts.push(tokens[i++]);
  const type = typeParts.join(" ").toLowerCase().replace(/\s+/g, " ").replace(/"/g, "");
  const rest = tokens.slice(i).join(" ");
  const col = { type: normType(type), nullable: !/not null/i.test(rest) && !/primary key/i.test(rest), default: null };
  const dm = rest.match(/default\s+(.+?)(?=\s+(not null|null|primary key|references|unique|check|constraint)\b|$)/i);
  if (dm) col.default = parseDefault(dm[1], col.type);
  t.columns[name] = col;
  if (/primary key/i.test(rest)) t.pk = [name];
  if (/\bunique\b/i.test(rest)) t.uniques.push({ cols: [name] });
  const fk = rest.match(/references\s+([\w."]+)\s*\(([^)]+)\)(.*)$/i);
  if (fk) t.fks.push({ col: name, table: ident(fk[1]), refCol: ident(fk[2]), onDelete: onDelete(fk[3]) });
}
const onDelete = (s = "") => (s.match(/on delete (cascade|set null|restrict|no action|set default)/i)?.[1] ?? "no action").toLowerCase();
function normType(t) {
  if (/^timestamp/.test(t)) return "timestamptz";
  if (/^date$/.test(t)) return "date";
  if (/\[\]$/.test(t)) return "array";
  if (/^jsonb?$/.test(t)) return "json";
  if (/^(int|integer|bigint|smallint|serial|bigserial)/.test(t)) return "int";
  if (/^(numeric|decimal|real|double)/.test(t)) return "number";
  if (/^bool/.test(t)) return "boolean";
  if (/^uuid$/.test(t)) return "uuid";
  return "text";
}
function addConstraint(t, def) {
  const d = def.replace(/^constraint\s+\S+\s+/i, "");
  let m;
  if ((m = d.match(/^primary key\s*\(([^)]+)\)/i))) t.pk = cols(m[1]);
  else if ((m = d.match(/^unique\s*(?:nulls not distinct\s*)?\(([^)]+)\)/i))) t.uniques.push({ cols: cols(m[1]) });
  else if ((m = d.match(/^foreign key\s*\(([^)]+)\)\s*references\s+([\w."]+)\s*\(([^)]+)\)(.*)$/i)))
    t.fks.push({ col: ident(m[1]), table: ident(m[2]), refCol: ident(m[3]), onDelete: onDelete(m[4]) });
  else if (!/^check\b/i.test(d) && !/^exclude\b/i.test(d)) warnings.push(`unhandled constraint on ${t.name}: ${d.slice(0, 80)}`);
}

for (const stmt of splitTop(sql, ";")) {
  const s = stmt.replace(/\s+/g, " ").trim();
  let m;
  if ((m = s.match(new RegExp(`^create table (?:if not exists )?(?:public\\.)?${S}\\.(\\w+) \\((.*)\\)$`, "i")))) {
    const t = (tables[m[1]] = { name: m[1], columns: {}, pk: [], uniques: [], fks: [] });
    for (const item of splitTop(m[2], ",")) {
      if (/^(constraint|primary key|unique|foreign key|check|exclude)\b/i.test(item)) addConstraint(t, item);
      else addColumn(t, item);
    }
  } else if ((m = s.match(new RegExp(`^alter table (?:only )?(?:if exists )?${S}\\.(\\w+) (.*)$`, "i")))) {
    const t = tables[m[1]];
    if (!t) { warnings.push(`alter on unknown table ${m[1]}`); continue; }
    for (const action of splitTop(m[2], ",")) {
      let a;
      if ((a = action.match(/^add column (?:if not exists )?(.*)$/i))) { if (!t.columns[ident(a[1].split(/\s+/)[0])]) addColumn(t, a[1]); }
      else if ((a = action.match(/^add (constraint .*|unique.*|primary key.*|foreign key.*)$/i))) addConstraint(t, a[1]);
      else if ((a = action.match(/^drop column (?:if exists )?(\w+)/i))) delete t.columns[a[1]];
      else if ((a = action.match(/^alter column (\w+) set default (.*)$/i))) t.columns[a[1]] && (t.columns[a[1]].default = parseDefault(a[2], t.columns[a[1]].type));
      else if ((a = action.match(/^alter column (\w+) drop default/i))) t.columns[a[1]] && (t.columns[a[1]].default = null);
      else if ((a = action.match(/^alter column (\w+) set not null/i))) t.columns[a[1]] && (t.columns[a[1]].nullable = false);
      else if ((a = action.match(/^alter column (\w+) drop not null/i))) t.columns[a[1]] && (t.columns[a[1]].nullable = true);
      else if ((a = action.match(/^alter column (\w+) (?:set data )?type (\S+)/i))) t.columns[a[1]] && (t.columns[a[1]].type = normType(a[2].toLowerCase()));
      else if ((a = action.match(/^drop constraint (?:if exists )?(\w+)/i))) {
        // Named unique constraints are rare here; checks are not modelled.
        if (/_key$|unique|uniq/i.test(a[1])) warnings.push(`drop constraint ${a[1]} on ${t.name} — verify uniques`);
      }
      else if (!/^(enable|disable|force|no force) row level security|^owner to|^replica identity/i.test(action)) warnings.push(`unhandled alter on ${t.name}: ${action.slice(0, 90)}`);
    }
  } else if ((m = s.match(new RegExp(`^create unique index (?:concurrently )?(?:if not exists )?(\\w+) on (?:only )?${S}\\.(\\w+)(?: using \\w+)? ?\\((.*?)\\)(?: where ([^()]*(?:\\([^()]*\\))?[^()]*))?$`, "i")))) {
    // Items are plain columns or coalesce(a, b, ...) expressions (stored as "coalesce:a,b,...").
    const items = splitTop(m[3], ",").map((x) => {
      const c = x.match(/^coalesce\s*\((.*)\)$/i);
      return c ? "coalesce:" + cols(c[1]).join(",") : ident(x.split(/\s+/)[0]);
    });
    indexes[m[1]] = { table: m[2], cols: items, where: m[4] ? m[4].trim() : null };
  } else if ((m = s.match(new RegExp(`^drop index (?:if exists )?(?:${S}\\.)?(\\w+)`, "i")))) {
    delete indexes[m[1]];
  }
}

function parseWhere(w) {
  if (!w) return null;
  const parts = w.replace(/[()]/g, "").split(/\s+and\s+/i).map((p) => {
    const m = p.trim().match(/^(\w+) is (not )?null$/i);
    if (!m) { warnings.push(`unhandled partial index predicate: ${w}`); return null; }
    return { col: m[1], isNull: !m[2] };
  });
  return parts.every(Boolean) ? parts : null;
}
for (const [name, ix] of Object.entries(indexes)) {
  const t = tables[ix.table];
  if (!t) { warnings.push(`index ${name} on unknown table`); continue; }
  t.uniques.push({ name, cols: ix.cols, where: parseWhere(ix.where) });
}
for (const t of Object.values(tables)) {
  // de-duplicate identical unique definitions
  const seen = new Set();
  t.uniques = t.uniques.filter((u) => { const k = u.cols.join(",") + JSON.stringify(u.where ?? null); if (seen.has(k)) return false; seen.add(k); return true; });
  if (!t.pk.length) warnings.push(`no primary key on ${t.name}`);
  // updated_at is bumped on UPDATE only where the live database has the set_updated_at trigger (verified against
  // pg_trigger on 2026-12-09: every table with an updated_at column except these three).
  t.updatedAt = "updated_at" in t.columns && !NO_UPDATED_AT_TRIGGER.has(t.name);
}

// Optional cross-check with the live schema (columns and defaults) from PostgREST's OpenAPI.
if (process.argv.includes("--check") && existsSync(".data/schema/openapi.json")) {
  const defs = JSON.parse(readFileSync(".data/schema/openapi.json", "utf8")).definitions ?? {};
  for (const [name, d] of Object.entries(defs)) {
    const t = tables[name];
    if (!t) { warnings.push(`live table missing from registry: ${name}`); continue; }
    const live = Object.keys(d.properties ?? {});
    for (const c of live) if (!t.columns[c]) warnings.push(`live column missing: ${name}.${c}`);
    for (const c of Object.keys(t.columns)) if (!live.includes(c)) warnings.push(`registry column not live: ${name}.${c}`);
    const pk = live.filter((c) => (d.properties[c].description ?? "").includes("<pk/>"));
    if (pk.join() !== t.pk.join()) warnings.push(`pk mismatch ${name}: live ${pk} vs ${t.pk}`);
  }
  for (const name of Object.keys(tables)) if (!defs[name]) warnings.push(`registry table not live: ${name}`);
}

writeFileSync("server/db/schema.json", JSON.stringify({ schema: S, tables }, null, 1) + "\n");
console.log(`${Object.keys(tables).length} tables → server/db/schema.json`);
if (warnings.length) console.log("Warnings:\n  " + warnings.join("\n  "));
