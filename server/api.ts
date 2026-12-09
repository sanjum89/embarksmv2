// Web-standard handlers for the data, function and storage APIs. The middleware gate already rejects requests
// without a site session; each handler checks again (defence in depth) and requires same-origin requests.
//   POST /api/db                     { queries: (Query | RpcCall)[] } → { results: QueryResult[] }  (X-Embark-Data: 1)
//   *    /api/fn/<name>              the ported Supabase Edge Functions (server/functions)
//   GET  /api/storage/<bucket>/<p>   file bytes;  ?list=<prefix> lists a folder
//   PUT  /api/storage/<bucket>/<p>   upload (X-Embark-Data: 1, x-upsert: true|false)
//   POST /api/storage/<bucket>       { remove: string[] } (X-Embark-Data: 1)
import { Tx, execute, schema } from "./db/engine.js";
import { callRpc } from "./db/rpc.js";
import { BUCKETS, getBlob, headBlob, listBlobs, putBlob, removeBlobs } from "./db/blobs.js";
import { hasValidSession } from "./session.js";
import type { Query, QueryResult, RpcCall } from "../shared/db-types.js";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return request.headers.get("sec-fetch-site") !== "cross-site";
  try {
    return new URL(origin).host === (request.headers.get("x-forwarded-host") ?? request.headers.get("host"));
  } catch {
    return false;
  }
}
const dataHeader = (request: Request) => request.headers.get("x-embark-data") === "1";

async function authorised(request: Request, needsHeader: boolean): Promise<Response | null> {
  if (!(await hasValidSession(request))) return json({ error: "Not signed in" }, 401);
  if (!sameOrigin(request) || (needsHeader && !dataHeader(request))) return json({ error: "Forbidden" }, 403);
  return null;
}

const ACTIONS = new Set(["select", "insert", "update", "upsert", "delete"]);
const MAX_BODY = 4 * 1024 * 1024;

export async function dbHandler(request: Request): Promise<Response> {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const denied = await authorised(request, true);
  if (denied) return denied;
  const text = await request.text();
  if (text.length > MAX_BODY) return json({ error: "Request too large" }, 413);
  let body: { queries?: unknown };
  try { body = JSON.parse(text); } catch { return json({ error: "Invalid JSON" }, 400); }
  const queries = Array.isArray(body.queries) ? (body.queries as (Query | RpcCall)[]) : null;
  if (!queries || !queries.length || queries.length > 100) return json({ error: "Expected 1–100 queries" }, 400);

  const started = performance.now();
  const tx = new Tx();
  await tx.preload([...new Set(queries.filter((q): q is Query => "table" in q && !!schema[q.table]).map((q) => q.table))]);
  const results: QueryResult[] = [];
  for (const q of queries) {
    if ("rpc" in q) { results.push(await callRpc(String(q.rpc), (q.args ?? {}) as Record<string, unknown>, { service: false }, tx)); continue; }
    if (typeof q.table !== "string" || !ACTIONS.has(q.action)) {
      results.push({ data: null, error: { message: "Invalid query", code: "PGRST100", details: null, hint: null }, count: null, status: 400, statusText: "Error" });
      continue;
    }
    try {
      results.push(await execute(q, tx));
    } catch (e) {
      console.error("db query failed", q.table, q.action, e);
      results.push({ data: null, error: { message: "Data service error", code: "XX000", details: null, hint: null }, count: null, status: 500, statusText: "Error" });
    }
  }
  // Server-Timing lets the browser's network panel (and checks) see time spent in this function.
  const res = json({ results });
  res.headers.set("Server-Timing", `db;dur=${(performance.now() - started).toFixed(1)}`);
  return res;
}

export async function fnHandler(request: Request, name: string): Promise<Response> {
  const denied = await authorised(request, false);
  if (denied) return denied;
  const { functionHandlers } = await import("./functions/index.js");
  const handler = functionHandlers[name];
  if (!handler) return json({ error: `Unknown function ${name}` }, 404);
  try {
    return await handler(request);
  } catch (e) {
    console.error(`function ${name} failed`, e);
    return json({ error: "Function failed" }, 500);
  }
}

export async function storageHandler(request: Request, bucket: string, path: string): Promise<Response> {
  if (!BUCKETS.has(bucket)) return json({ error: "Bucket not found" }, 404);
  const m = request.method;
  const denied = await authorised(request, m !== "GET" && m !== "HEAD");
  if (denied) return denied;
  const url = new URL(request.url);

  if (m === "GET" && url.searchParams.has("list")) return json(await listBlobs(bucket, url.searchParams.get("list") ?? ""));
  if (m === "GET" || m === "HEAD") {
    const meta = await headBlob(bucket, path);
    if (!meta) return json({ error: "Object not found" }, 404);
    const headers = { "Content-Type": meta.contentType, "Content-Length": String(meta.size), ETag: `"${meta.etag}"`, "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff" };
    if (request.headers.get("if-none-match") === `"${meta.etag}"`) return new Response(null, { status: 304, headers });
    if (m === "HEAD") return new Response(null, { headers });
    const blob = await getBlob(bucket, path);
    if (!blob) return json({ error: "Object not found" }, 404);
    const total = blob.bytes.length;
    const range = request.headers.get("range")?.match(/^bytes=(\d*)-(\d*)$/);
    if (range && (range[1] || range[2])) {
      // Audio players seek with Range requests.
      const start = range[1] ? Number(range[1]) : Math.max(0, total - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
      if (start >= total || start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
      return new Response(blob.bytes.subarray(start, end + 1), { status: 206, headers: { ...headers, "Content-Length": String(end - start + 1), "Content-Range": `bytes ${start}-${end}/${total}`, "Accept-Ranges": "bytes" } });
    }
    return new Response(blob.bytes, { headers: { ...headers, "Accept-Ranges": "bytes" } });
  }
  if (m === "PUT") {
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length > MAX_BODY) return json({ error: "File too large" }, 413);
    const r = await putBlob(bucket, path, bytes, request.headers.get("content-type") ?? "application/octet-stream", request.headers.get("x-upsert") === "true");
    return json(r, r.error ? Number(r.error.statusCode) : 200);
  }
  if (m === "POST") {
    const body = (await request.json().catch(() => ({}))) as { remove?: unknown };
    if (!Array.isArray(body.remove)) return json({ error: "Expected { remove: [...] }" }, 400);
    return json(await removeBlobs(bucket, body.remove.map(String)));
  }
  return json({ error: "Method not allowed" }, 405);
}

/** Splits /api/fn/<name> and /api/storage/<bucket>/<path> (or the ?name= / ?bucket=&path= rewrite forms). */
export function parseFnName(url: URL): string {
  return url.searchParams.get("name") ?? decodeURIComponent(url.pathname.replace(/^\/api\/fn\/?/, "").split("/")[0] ?? "");
}
export function parseStoragePath(url: URL): { bucket: string; path: string } {
  if (url.searchParams.has("bucket")) return { bucket: url.searchParams.get("bucket")!, path: url.searchParams.get("path") ?? "" };
  const [bucket = "", ...rest] = url.pathname.replace(/^\/api\/storage\/?/, "").split("/");
  return { bucket: decodeURIComponent(bucket), path: rest.map(decodeURIComponent).join("/") };
}
