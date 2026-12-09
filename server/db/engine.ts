// Server only. Executes the app's table queries (the subset of PostgREST/supabase-js semantics the code uses)
// against Redis. Layout, all under the shared database's `embarksmv2:` namespace:
//   embarksmv2:t:<table>   hash  <id> → row JSON (column names and value formats as PostgREST returned them)
//   embarksmv2:v:<table>   int   bumped on every write; lets each server instance cache a table until it changes
// Constraints come from server/db/schema.json (built from the Supabase migrations): primary keys, column defaults,
// unique constraints (partial and coalesce() ones too), foreign keys with ON DELETE CASCADE / SET NULL, and the
// updated_at triggers (set_updated_at: always now() on UPDATE), and the single non-trivial RLS rule.
import { createHash, randomUUID } from "node:crypto";
import schemaJson from "./schema.json" with { type: "json" };
import { PREFIX, getKv, type Kv, type KvCommand } from "./kv.js";
import type { Filter, Query, QueryResult, DbError, Row } from "../../shared/db-types.js";

type Column = { type: string; nullable: boolean; default: null | { kind: string; value?: unknown } };
type Unique = { name?: string; cols: string[]; where?: { col: string; isNull: boolean }[] | null };
type Fk = { col: string; table: string; refCol: string; onDelete: string };
type TableDef = { name: string; columns: Record<string, Column>; pk: string[]; uniques: Unique[]; fks: Fk[]; updatedAt: boolean };
export const schema = (schemaJson as unknown as { tables: Record<string, TableDef> }).tables;

const tKey = (t: string) => `${PREFIX}t:${t}`;
const vKey = (t: string) => `${PREFIX}v:${t}`;

// ---------- errors (PostgREST-shaped) ----------
export class DbFailure extends Error {
  constructor(public error: DbError, public status = 400) { super(error.message); }
}
const fail = (code: string, message: string, details: string | null = null, status = 400): never => {
  throw new DbFailure({ code, message, details, hint: null }, status);
};

// ---------- table cache ----------
type Cached = { version: string | null; rows: Map<string, Row> };
const cache = new Map<string, Cached>();

function parseHash(flat: unknown): Map<string, Row> {
  const arr = (flat as string[]) ?? [];
  const m = new Map<string, Row>();
  for (let i = 0; i < arr.length; i += 2) m.set(arr[i], JSON.parse(arr[i + 1]));
  return m;
}

/** Loads tables, reusing this instance's copy when the version counter is unchanged (one MGET per call). */
export async function loadTables(kv: Kv, tables: string[], fresh = false): Promise<Map<string, Map<string, Row>>> {
  const names = [...new Set(tables)];
  const out = new Map<string, Map<string, Row>>();
  if (!names.length) return out;
  const versions = (await kv.command(["MGET", ...names.map(vKey)])) as (string | null)[];
  const stale = names.filter((n, i) => fresh || !cache.has(n) || cache.get(n)!.version !== versions[i] || versions[i] === null);
  if (stale.length) {
    const res = await kv.pipeline(stale.flatMap((n) => [["GET", vKey(n)], ["HGETALL", tKey(n)]] as KvCommand[]));
    stale.forEach((n, i) => cache.set(n, { version: res[i * 2] as string | null, rows: parseHash(res[i * 2 + 1]) }));
  }
  for (const n of names) out.set(n, cache.get(n)!.rows);
  return out;
}

// A unit of work: reads see earlier writes in the same request; writes are flushed atomically per statement.
export class Tx {
  private tables = new Map<string, Map<string, Row>>();
  constructor(public kv: Kv = getKv()) {}
  async table(name: string, fresh = false): Promise<Map<string, Row>> {
    if (!this.tables.has(name) || fresh) {
      const m = await loadTables(this.kv, [name], fresh);
      this.tables.set(name, new Map(m.get(name)!));
    }
    return this.tables.get(name)!;
  }
  async preload(names: string[]) {
    const missing = names.filter((n) => !this.tables.has(n));
    const m = await loadTables(this.kv, missing);
    for (const [n, rows] of m) this.tables.set(n, new Map(rows));
  }
  async write(changes: { table: string; put: Row[]; del: string[] }[]) {
    const cmds: KvCommand[] = [];
    for (const c of changes) {
      if (!c.put.length && !c.del.length) continue;
      const t = await this.table(c.table);
      let batch: string[] = [], bytes = 0;
      for (const r of c.put) {
        const json = JSON.stringify(r);
        if (batch.length && bytes + json.length > 1_000_000) { cmds.push(["HSET", tKey(c.table), ...batch]); batch = []; bytes = 0; }
        batch.push(String(r.id), json);
        bytes += json.length;
      }
      if (batch.length) cmds.push(["HSET", tKey(c.table), ...batch]);
      if (c.del.length) cmds.push(["HDEL", tKey(c.table), ...c.del]);
      cmds.push(["INCR", vKey(c.table)]);
      for (const r of c.put) t.set(String(r.id), r);
      for (const id of c.del) t.delete(id);
      cache.delete(c.table); // next read on this instance refetches
    }
    // Keep each request well under Upstash's request size limit; a very large statement is split into
    // several atomic groups (in practice only bulk demo resets get near this).
    const groups: KvCommand[][] = [[]];
    let size = 0;
    for (const c of cmds) {
      const n = c.reduce<number>((s, a) => s + String(a).length, 0);
      if (size + n > 4_000_000 && groups[groups.length - 1].length) { groups.push([]); size = 0; }
      groups[groups.length - 1].push(c);
      size += n;
    }
    for (const g of groups) if (g.length) await this.kv.transaction(g);
  }
}

// ---------- value handling ----------
const TS_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?(Z|[+-]\d{2}(:?\d{2})?)?$/;
function normalise(def: Column | undefined, v: unknown): unknown {
  if (v === undefined || v === null || !def) return v ?? null;
  switch (def.type) {
    case "timestamptz": {
      const d = v instanceof Date ? v : new Date(String(v));
      return isNaN(d.getTime()) ? fail("22007", `invalid input syntax for type timestamp with time zone: "${v}"`) : d.toISOString().replace("Z", "+00:00");
    }
    case "date": {
      const s = v instanceof Date ? v.toISOString() : String(v);
      return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : fail("22007", `invalid input syntax for type date: "${v}"`);
    }
    case "int": case "number": {
      if (typeof v === "number") return def.type === "int" ? Math.trunc(v) : v;
      const n = Number(v);
      return v === "" || isNaN(n) ? fail("22P02", `invalid input syntax for type ${def.type === "int" ? "integer" : "numeric"}: "${v}"`) : n;
    }
    case "boolean":
      if (typeof v === "boolean") return v;
      if (["true", "t", "1"].includes(String(v).toLowerCase())) return true;
      if (["false", "f", "0"].includes(String(v).toLowerCase())) return false;
      return fail("22P02", `invalid input syntax for type boolean: "${v}"`);
    case "uuid": {
      const s = String(v).toLowerCase();
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s) ? s : fail("22P02", `invalid input syntax for type uuid: "${v}"`);
    }
    case "text": return typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);
    default: return v; // json, array
  }
}
function defaultValue(def: Column): unknown {
  const d = def.default;
  if (!d) return null;
  if (d.kind === "uuid") return randomUUID();
  if (d.kind === "now") return new Date().toISOString().replace("Z", "+00:00");
  if (d.kind === "today") return new Date().toISOString().slice(0, 10);
  return structuredClone(d.value ?? null);
}

function cmp(a: unknown, b: unknown, type?: string): number {
  if (type === "timestamptz" || type === "date" || (typeof a === "string" && typeof b === "string" && TS_RE.test(a) && TS_RE.test(b))) {
    const x = Date.parse(String(a)), y = Date.parse(String(b));
    if (!isNaN(x) && !isNaN(y)) return x - y;
  }
  if (typeof a === "number" || typeof b === "number" || type === "int" || type === "number") {
    const x = Number(a), y = Number(b);
    if (!isNaN(x) && !isNaN(y)) return x - y;
  }
  if (typeof a === "boolean" || typeof b === "boolean") return Number(a === true || a === "true") - Number(b === true || b === "true");
  const x = typeof a === "object" ? JSON.stringify(a) : String(a);
  const y = typeof b === "object" ? JSON.stringify(b) : String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
const likeRe = (pattern: string, flags: string) =>
  new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/[%*]/g, ".*").replace(/_/g, ".") + "$", flags + "s");

// Parses PostgREST list literals like "(a,b,\"c d\")" used by .not("col","in","(...)") and .or().
function parseList(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  const s = String(v).trim().replace(/^\(|\)$/g, "");
  return s ? s.split(",").map((x) => x.trim().replace(/^"(.*)"$/, "$1")) : [];
}
function literal(v: string): unknown {
  if (v === "null") return null;
  if (v === "true") return true;
  if (v === "false") return false;
  return v;
}

function test(row: Row, f: Filter, def: TableDef): boolean {
  if ("or" in f) return parseLogic(f.or, "or").some((g) => test(row, g, def));
  if ("and" in f) return parseLogic(f.and, "and").every((g) => test(row, g, def));
  const col = f.col.split("->")[0];
  if (!(col in def.columns)) fail("42703", `column ${def.name}.${col} does not exist`);
  const type = def.columns[col].type;
  const a = row[col];
  let r: boolean;
  switch (f.op) {
    case "eq": r = a !== null && a !== undefined && f.value !== null && cmp(a, f.value, type) === 0; break;
    case "neq": r = a !== null && a !== undefined && f.value !== null && cmp(a, f.value, type) !== 0; break;
    case "gt": r = a != null && cmp(a, f.value, type) > 0; break;
    case "gte": r = a != null && cmp(a, f.value, type) >= 0; break;
    case "lt": r = a != null && cmp(a, f.value, type) < 0; break;
    case "lte": r = a != null && cmp(a, f.value, type) <= 0; break;
    case "like": r = a != null && likeRe(String(f.value), "").test(String(a)); break;
    case "ilike": r = a != null && likeRe(String(f.value), "i").test(String(a)); break;
    case "is": {
      const v = typeof f.value === "string" ? literal(f.value.toLowerCase()) : f.value;
      r = v === null ? a === null || a === undefined : a === v;
      break;
    }
    case "in": r = a != null && parseList(f.value).some((v) => v !== null && cmp(a, v, type) === 0); break;
    case "contains": r = contains(a, typeof f.value === "string" ? parseArrayLiteral(f.value) : f.value); break;
    case "containedBy": r = contains(typeof f.value === "string" ? parseArrayLiteral(f.value) : f.value, a); break;
    case "overlaps": {
      const vals = Array.isArray(f.value) ? f.value : parseArrayLiteral(String(f.value));
      r = Array.isArray(a) && (vals as unknown[]).some((v) => a.some((x) => cmp(x, v) === 0));
      break;
    }
    default: return fail("PGRST100", `unsupported filter operator: ${f.op}`);
  }
  if (f.not) {
    // NOT of a comparison with NULL is still NULL (excluded) in SQL, except for IS.
    if (f.op !== "is" && (a === null || a === undefined)) return false;
    return !r;
  }
  return r;
}
function parseArrayLiteral(s: string): unknown {
  const t = s.trim();
  if (t.startsWith("{") && !t.includes(":")) return t.replace(/^\{|\}$/g, "").split(",").filter(Boolean).map((x) => x.trim().replace(/^"(.*)"$/, "$1"));
  try { return JSON.parse(t); } catch { return t; }
}
function contains(a: unknown, b: unknown): boolean {
  if (a == null) return false;
  if (Array.isArray(b)) return Array.isArray(a) && b.every((v) => a.some((x) => JSON.stringify(x) === JSON.stringify(v) || cmp(x, v) === 0));
  if (b && typeof b === "object") return typeof a === "object" && Object.entries(b).every(([k, v]) => contains((a as Row)[k], v) || JSON.stringify((a as Row)[k]) === JSON.stringify(v));
  return cmp(a, b) === 0;
}

// "a.eq.1,b.is.null,and(c.gt.2,d.lt.3)" → filters
function parseLogic(expr: string, _kind: string): Filter[] {
  const parts: string[] = []; let depth = 0, cur = "", q = false;
  for (const ch of expr) {
    if (ch === '"') q = !q;
    if (!q && ch === "(") depth++;
    if (!q && ch === ")") depth--;
    if (!q && ch === "," && depth === 0) { parts.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (cur) parts.push(cur);
  return parts.map((p): Filter => {
    p = p.trim();
    let m = p.match(/^(and|or)\((.*)\)$/s);
    if (m) return (m[1] === "and" ? { and: m[2] } : { or: m[2] }) as Filter;
    if (/^not\.(and|or)\(/.test(p)) return fail("PGRST100", `negated logic groups are not supported (${expr})`);
    m = p.match(/^([\w>-]+)\.(not\.)?(\w+)\.(.*)$/s);
    if (!m) return fail("PGRST100", `failed to parse logic tree (${expr})`);
    const [, col, not, op, raw] = m;
    const value = op === "in" ? parseList(raw) : literal(raw.replace(/^"(.*)"$/s, "$1"));
    return { col, op: op as never, value, not: !!not };
  });
}

function matchAll(rows: Iterable<Row>, filters: Filter[], def: TableDef): Row[] {
  const out: Row[] = [];
  for (const r of rows) if (filters.every((f) => test(r, f, def))) out.push(r);
  return out;
}

function project(row: Row, columns: string, def: TableDef): Row {
  const list = columns.split(",").map((c) => c.trim()).filter(Boolean);
  if (!list.length || list.includes("*")) return { ...row };
  const out: Row = {};
  for (const item of list) {
    const m = item.match(/^(?:(\w+):)?(\w+)(?:::\w+)?$/);
    if (!m) fail("PGRST100", `unsupported select item "${item}" on ${def.name}`);
    const [, alias, col] = m!;
    if (!(col in def.columns)) fail("42703", `column ${def.name}.${col} does not exist`);
    out[alias ?? col] = row[col] ?? null;
  }
  return out;
}

function sortRows(rows: Row[], order: Query["order"], def: TableDef): Row[] {
  if (!order?.length) return rows;
  return [...rows].sort((x, y) => {
    for (const o of order) {
      const a = x[o.col], b = y[o.col];
      const an = a === null || a === undefined, bn = b === null || b === undefined;
      const nullsFirst = o.nullsFirst ?? !o.ascending; // Postgres: ASC NULLS LAST, DESC NULLS FIRST
      if (an || bn) { if (an && bn) continue; return (an ? -1 : 1) * (nullsFirst ? 1 : -1); }
      const c = cmp(a, b, def.columns[o.col]?.type);
      if (c !== 0) return o.ascending ? c : -c;
    }
    return 0;
  });
}

// ---------- constraints ----------
function uniqueKey(row: Row, u: Unique): string | null {
  if (u.where?.some((w) => (row[w.col] === null || row[w.col] === undefined) !== w.isNull)) return null;
  const vals: unknown[] = [];
  for (const c of u.cols) {
    const v = c.startsWith("coalesce:") ? c.slice(9).split(",").map((x) => row[x]).find((x) => x !== null && x !== undefined) ?? null : row[c];
    if (v === null || v === undefined) return null; // NULLs never conflict
    vals.push(typeof v === "object" ? JSON.stringify(v) : String(v));
  }
  return JSON.stringify(vals);
}
function checkUnique(def: TableDef, table: Map<string, Row>, candidates: Row[]) {
  const ids = new Set(candidates.map((r) => String(r.id)));
  for (const u of def.uniques) {
    const seen = new Map<string, string>();
    for (const [id, r] of table) if (!ids.has(id)) { const k = uniqueKey(r, u); if (k) seen.set(k, id); }
    for (const r of candidates) {
      const k = uniqueKey(r, u);
      if (!k) continue;
      if (seen.has(k) && seen.get(k) !== String(r.id))
        fail("23505", `duplicate key value violates unique constraint "${u.name ?? `${def.name}_${u.cols.join("_")}_key`}"`, `Key (${u.cols.join(", ")}) already exists.`, 409);
      seen.set(k, String(r.id));
    }
  }
}

function buildRow(def: TableDef, input: Row, base?: Row): Row {
  for (const k of Object.keys(input)) if (!(k in def.columns)) fail("PGRST204", `Could not find the '${k}' column of '${def.name}' in the schema cache`);
  const row: Row = base ? { ...base } : {};
  if (!base) for (const [c, d] of Object.entries(def.columns)) row[c] = c in input && input[c] !== undefined ? null : defaultValue(d);
  for (const [k, v] of Object.entries(input)) if (v !== undefined) row[k] = normalise(def.columns[k], v);
  if (!base) for (const [c, d] of Object.entries(def.columns)) if (row[c] === null && !d.nullable && d.default && !(c in input)) row[c] = defaultValue(d);
  for (const [c, d] of Object.entries(def.columns))
    if (!d.nullable && (row[c] === null || row[c] === undefined))
      fail("23502", `null value in column "${c}" of relation "${def.name}" violates not-null constraint`);
  return row;
}

// ---------- execution ----------
const def = (t: string) => schema[t] ?? fail("42P01", `relation "embarksmv2.${t}" does not exist`, null, 404);

export async function execute(q: Query, tx = new Tx()): Promise<QueryResult> {
  try {
    const d = def(q.table);
    const result = await run(q, d, tx);
    return { ...result, error: null };
  } catch (e) {
    if (e instanceof DbFailure) return { data: null, error: e.error, count: null, status: e.status, statusText: "Error" };
    throw e;
  }
}

async function run(q: Query, d: TableDef, tx: Tx): Promise<Omit<QueryResult, "error">> {
  const filters = q.filters ?? [];
  let affected: Row[];
  let count: number | null = null;

  if (q.action === "select") {
    const rows = sortRows(matchAll((await tx.table(q.table)).values(), filters, d), q.order, d);
    count = q.count ? rows.length : null;
    affected = rows;
  } else if (q.action === "insert" || q.action === "upsert") {
    const input = (Array.isArray(q.values) ? q.values : [q.values]) as Row[];
    const table = await tx.table(q.table, true);
    const conflictCols = (q.onConflict ?? d.pk.join(",")).split(",").map((c) => c.trim());
    const puts: Row[] = [];
    affected = [];
    for (const v of input) {
      let existing: Row | undefined;
      if (q.action === "upsert") {
        const pending = [...table.values(), ...puts];
        existing = conflictCols.every((c) => v[c] !== undefined && v[c] !== null)
          ? [...pending].reverse().find((r) => conflictCols.every((c) => cmp(r[c], normalise(d.columns[c], v[c]), d.columns[c]?.type) === 0))
          : undefined;
      }
      if (existing) {
        if (q.ignoreDuplicates) continue;
        const row = buildRow(d, v, existing);
        row.id = existing.id;
        if (d.updatedAt) row.updated_at = new Date().toISOString().replace("Z", "+00:00");
        const i = puts.indexOf(existing);
        if (i >= 0) puts[i] = row; else puts.push(row);
        affected.push(row);
      } else {
        const row = buildRow(d, v);
        if (row.id == null) row.id = randomUUID();
        if (table.has(String(row.id)) || puts.some((p) => p.id === row.id)) {
          if (q.ignoreDuplicates) continue;
          fail("23505", `duplicate key value violates unique constraint "${d.name}_pkey"`, `Key (id)=(${row.id}) already exists.`, 409);
        }
        puts.push(row);
        affected.push(row);
      }
    }
    checkUnique(d, table, puts);
    await tx.write([{ table: q.table, put: puts, del: [] }]);
    count = q.count ? affected.length : null;
  } else if (q.action === "update") {
    const table = await tx.table(q.table, true);
    const patch = q.values as Row;
    const matched = matchAll(table.values(), filters, d);
    affected = matched.map((r) => {
      const row = buildRow(d, patch, r);
      if (d.updatedAt) row.updated_at = new Date().toISOString().replace("Z", "+00:00");
      return row;
    });
    checkUnique(d, table, affected);
    await tx.write([{ table: q.table, put: affected, del: [] }]);
    count = q.count ? affected.length : null;
  } else if (q.action === "delete") {
    const table = await tx.table(q.table, true);
    affected = matchAll(table.values(), filters, d);
    // The one non-trivial RLS rule in the live database: accounts_delete USING (is_default = false).
    if (q.table === "accounts") affected = affected.filter((r) => r.is_default !== true);
    await deleteRows(tx, d, affected);
    count = q.count ? affected.length : null;
  } else {
    return fail("PGRST100", `unsupported action ${q.action}`);
  }

  // Writes only return rows when .select() was chained (Prefer: return=representation).
  if (q.action !== "select" && !q.returning) return { data: null, count, status: q.action === "insert" ? 201 : 204, statusText: "OK" };

  let rows = q.action === "select" ? affected : sortRows(affected, q.order, d);
  if (q.range) rows = rows.slice(q.range[0], q.range[1] + 1);
  else if (q.limit != null) rows = rows.slice(0, q.limit);
  const projected = rows.map((r) => project(r, q.columns ?? "*", d));

  if (q.head) return { data: null, count, status: 200, statusText: "OK" };
  if (q.single || q.maybeSingle) {
    if (projected.length > 1 || (q.single && projected.length === 0))
      return fail("PGRST116", "JSON object requested, multiple (or no) rows returned", `The result contains ${projected.length} rows`, 406);
    return { data: projected[0] ?? null, count, status: 200, statusText: "OK" };
  }
  return { data: projected, count, status: q.action === "insert" ? 201 : 200, statusText: "OK" };
}

/** Deletes rows and applies ON DELETE CASCADE / SET NULL across the schema, in one atomic write. */
async function deleteRows(tx: Tx, d: TableDef, rows: Row[]) {
  const dels = new Map<string, Set<string>>();
  const puts = new Map<string, Map<string, Row>>();
  const queue: [TableDef, Row[]][] = [[d, rows]];
  while (queue.length) {
    const [t, rs] = queue.shift()!;
    const set = dels.get(t.name) ?? new Set();
    const fresh = rs.filter((r) => !set.has(String(r.id)));
    if (!fresh.length) continue;
    fresh.forEach((r) => set.add(String(r.id)));
    dels.set(t.name, set);
    for (const child of Object.values(schema)) {
      for (const fk of child.fks.filter((f) => f.table === t.name)) {
        const keys = new Set(fresh.map((r) => String(r[fk.refCol])));
        const childRows = [...(await tx.table(child.name, true)).values()].filter((r) => r[fk.col] != null && keys.has(String(r[fk.col])));
        if (!childRows.length) continue;
        if (fk.onDelete === "cascade") queue.push([child, childRows]);
        else if (fk.onDelete === "set null") {
          const m = puts.get(child.name) ?? new Map();
          for (const r of childRows) m.set(String(r.id), { ...(m.get(String(r.id)) ?? r), [fk.col]: null });
          puts.set(child.name, m);
        } else {
          fail("23503", `update or delete on table "${t.name}" violates foreign key constraint on table "${child.name}"`, null, 409);
        }
      }
    }
  }
  const names = new Set([...dels.keys(), ...puts.keys()]);
  await tx.write([...names].map((n) => ({
    table: n,
    del: [...(dels.get(n) ?? [])],
    put: [...(puts.get(n)?.values() ?? [])].filter((r) => !dels.get(n)?.has(String(r.id))),
  })));
}

/** embarksmv2.mirror_id(target, id): md5(target || ':' || id)::uuid */
export function mirrorId(target: string, id: string | null): string | null {
  if (id == null) return null;
  const h = createHash("md5").update(`${target}:${id}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
