// Server only. Key-value access for Embark SMV2, following Acme Embark's store (src/server/experienceconfig.ts,
// aistore.ts): Upstash Redis over its REST API with plain fetch (no SDK), connection from
//   KV_REST_API_URL + KV_REST_API_TOKEN (Vercel Marketplace integration) or UPSTASH_REDIS_REST_URL + _TOKEN.
// In development (not on Vercel) with neither set, a local JSON file stands in (EMBARK_DEV_STORE, default
// .data/embarksmv2-store.json, gitignored). Production never uses the file.
//
// The database (`embark-store`) is shared with Acme, DXC, boa and RoleGraph, so every key this app touches must
// start with `embarksmv2:` and only per-key commands are allowed — never KEYS/SCAN/FLUSH*/DBSIZE or anything
// else that reads or changes the whole database. `guard` enforces both before a command leaves the process.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const PREFIX = "embarksmv2:";
export type KvCommand = (string | number)[];
export interface Kv {
  kind: "redis" | "file";
  command(args: KvCommand, timeoutMs?: number): Promise<unknown>;
  /** Several commands in one request; results in order. Not atomic. */
  pipeline(commands: KvCommand[], timeoutMs?: number): Promise<unknown[]>;
  /** Several commands applied atomically (MULTI/EXEC). */
  transaction(commands: KvCommand[], timeoutMs?: number): Promise<unknown[]>;
}

// Command → positions of key arguments ("all" = every argument after the name).
const KEY_ARGS: Record<string, "first" | "all"> = {
  GET: "first", SET: "first", INCR: "first", EXISTS: "all", DEL: "all", MGET: "all",
  HGET: "first", HSET: "first", HDEL: "first", HGETALL: "first", HMGET: "first", HLEN: "first", HKEYS: "first", HSCAN: "first",
};

export function guard(cmd: KvCommand): KvCommand {
  const name = String(cmd[0]).toUpperCase();
  const mode = KEY_ARGS[name];
  if (!mode) throw new Error(`Redis command not allowed: ${name}`);
  const keys = mode === "first" ? [cmd[1]] : cmd.slice(1);
  if (!keys.length || keys.some((k) => typeof k !== "string" || !k.startsWith(PREFIX)))
    throw new Error(`Redis key outside ${PREFIX} namespace refused`);
  return [name, ...cmd.slice(1)];
}

export function storeEnv(env: Record<string, string | undefined> = process.env): { url: string; token: string } | null {
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url: url.replace(/\/$/, ""), token } : null;
}

export function createUpstashKv({ url, token }: { url: string; token: string }): Kv {
  const post = async (path: string, body: unknown, timeoutMs: number) => {
    const res = await fetch(url + path, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) throw new Error(`Redis request failed: ${res.status} ${(json as { error?: string })?.error ?? ""}`);
    return json;
  };
  const unwrap = (items: unknown) =>
    (items as { result?: unknown; error?: string }[]).map((r) => {
      if (r.error) throw new Error(`Redis error: ${r.error}`);
      return r.result;
    });
  const str = (c: KvCommand) => guard(c).map(String);
  return {
    kind: "redis",
    async command(args, t = 10000) {
      const r = (await post("", str(args), t)) as { result?: unknown; error?: string };
      if (r.error) throw new Error(`Redis error: ${r.error}`);
      return r.result;
    },
    async pipeline(cmds, t = 15000) {
      return cmds.length ? unwrap(await post("/pipeline", cmds.map(str), t)) : [];
    },
    async transaction(cmds, t = 15000) {
      return cmds.length ? unwrap(await post("/multi-exec", cmds.map(str), t)) : [];
    },
  };
}

// Development stand-in: the commands above, in one JSON file. Writes are serialised in-process, atomic replace.
export function createFileKv(path: string): Kv {
  let chain: Promise<unknown> = Promise.resolve();
  type Data = Record<string, string | Record<string, string>>;
  const load = (): Data => { try { return JSON.parse(readFileSync(path, "utf8")) || {}; } catch { return {}; } };
  const save = (d: Data) => {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(d));
    renameSync(tmp, path);
  };
  const hash = (d: Data, k: string, create = false) => {
    const v = d[k];
    if (v && typeof v === "object") return v;
    if (create) return (d[k] = {}) as Record<string, string>;
    return null;
  };
  const apply = (d: Data, raw: KvCommand): unknown => {
    const [name, key, ...rest] = guard(raw).map(String);
    switch (name) {
      case "GET": return typeof d[key] === "string" ? d[key] : null;
      case "SET": d[key] = rest[0]; return "OK";
      case "INCR": { const n = (Number(d[key]) || 0) + 1; d[key] = String(n); return n; }
      case "MGET": return [key, ...rest].map((k) => (typeof d[k] === "string" ? d[k] : null));
      case "EXISTS": return [key, ...rest].filter((k) => d[k] !== undefined).length;
      case "DEL": return [key, ...rest].reduce((n, k) => (d[k] !== undefined ? (delete d[k], n + 1) : n), 0);
      case "HGET": return hash(d, key)?.[rest[0]] ?? null;
      case "HMGET": { const h = hash(d, key); return rest.map((f) => h?.[f] ?? null); }
      case "HGETALL": return Object.entries(hash(d, key) ?? {}).flat();
      case "HKEYS": return Object.keys(hash(d, key) ?? {});
      case "HLEN": return Object.keys(hash(d, key) ?? {}).length;
      case "HSET": { const h = hash(d, key, true)!; let n = 0; for (let i = 0; i < rest.length; i += 2) { if (!(rest[i] in h)) n++; h[rest[i]] = rest[i + 1]; } return n; }
      case "HDEL": { const h = hash(d, key); let n = 0; for (const f of rest) if (h && f in h) { delete h[f]; n++; } if (h && !Object.keys(h).length) delete d[key]; return n; }
      case "HSCAN": return ["0", Object.entries(hash(d, key) ?? {}).flat()];
      default: throw new Error(`unsupported command ${name}`);
    }
  };
  const isWrite = (c: KvCommand) => ["SET", "INCR", "DEL", "HSET", "HDEL"].includes(String(c[0]).toUpperCase());
  const run = <T>(cmds: KvCommand[], pick: (r: unknown[]) => T): Promise<T> => {
    const next = chain.then(() => {
      const d = load();
      const out = cmds.map((c) => apply(d, c));
      if (cmds.some(isWrite)) save(d);
      return pick(out);
    });
    chain = next.catch(() => {});
    return next;
  };
  return {
    kind: "file",
    command: (args) => run([args], (r) => r[0]),
    pipeline: (cmds) => run(cmds, (r) => r),
    transaction: (cmds) => run(cmds, (r) => r),
  };
}

let cached: { signature: string; kv: Kv } | null = null;
/** The store for this process: Redis when configured; the dev file only outside Vercel/production. */
export function getKv(env: Record<string, string | undefined> = process.env): Kv {
  const found = storeEnv(env);
  const onVercel = !!env.VERCEL || env.NODE_ENV === "production";
  const file = resolve(process.cwd(), env.EMBARK_DEV_STORE || ".data/embarksmv2-store.json");
  if (!found && onVercel) throw new Error("Data store is not configured (KV_REST_API_URL / KV_REST_API_TOKEN).");
  const signature = found ? `redis\n${found.url}\n${found.token.length}` : `file\n${file}`;
  if (!cached || cached.signature !== signature) cached = { signature, kv: found ? createUpstashKv(found) : createFileKv(file) };
  return cached.kv;
}
