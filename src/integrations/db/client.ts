// Browser data client. Same call shapes the app used with supabase-js (.from().select()…, .rpc(),
// .functions.invoke(), .storage.from()), but every operation goes to this site's own server API, which
// requires the site session and runs the query against the Upstash Redis store. No credentials live here.
//
// Queries issued in the same tick are sent together in one POST /api/db and executed in order.
import { QueryBuilder } from "../../../shared/db-builder";
import type { Query, QueryResult, RpcCall } from "../../../shared/db-types";

const DATA_HEADERS = { "Content-Type": "application/json", "X-Embark-Data": "1" };

const toLogin = () => {
  if (typeof window !== "undefined") window.location.assign("/login");
};
const failure = (message: string, status = 0): QueryResult => ({
  data: null, error: { message, code: String(status || "FETCH_ERROR"), details: null, hint: null }, count: null, status, statusText: "Error",
});

type Pending = { item: Query | RpcCall; resolve: (r: QueryResult) => void };
let queue: Pending[] = [];
let scheduled = false;

async function flush() {
  const batch = queue;
  queue = [];
  scheduled = false;
  for (let i = 0; i < batch.length; i += 100) {
    const part = batch.slice(i, i + 100);
    try {
      const res = await fetch("/api/db", {
        method: "POST",
        credentials: "same-origin",
        headers: DATA_HEADERS,
        body: JSON.stringify({ queries: part.map((p) => p.item) }),
      });
      if (res.status === 401) { toLogin(); part.forEach((p) => p.resolve(failure("Not signed in", 401))); continue; }
      if (!res.ok) { part.forEach((p) => p.resolve(failure(`Data service error (${res.status})`, res.status))); continue; }
      const { results } = (await res.json()) as { results: QueryResult[] };
      part.forEach((p, j) => p.resolve(results[j] ?? failure("Missing result")));
    } catch (e) {
      part.forEach((p) => p.resolve(failure(e instanceof Error ? e.message : "Network error")));
    }
  }
}

function send(item: Query | RpcCall): Promise<QueryResult> {
  return new Promise((resolve) => {
    queue.push({ item, resolve });
    if (!scheduled) {
      scheduled = true;
      setTimeout(flush, 0);
    }
  });
}

// supabase-js FunctionsHttpError look-alike: callers read error.message and sometimes error.context.
class FunctionsHttpError extends Error {
  constructor(public context: Response) {
    super("Edge Function returned a non-2xx status code");
    this.name = "FunctionsHttpError";
  }
}

async function invoke<T = any>(name: string, opts: { body?: unknown; headers?: Record<string, string>; method?: string } = {}) {
  const isJson = opts.body !== undefined && !(opts.body instanceof Blob) && !(opts.body instanceof FormData) && typeof opts.body !== "string";
  try {
    const res = await fetch(`/api/fn/${encodeURIComponent(name)}`, {
      method: opts.method ?? "POST",
      credentials: "same-origin",
      headers: { ...(isJson ? { "Content-Type": "application/json" } : {}), ...opts.headers },
      body: opts.body === undefined ? undefined : isJson ? JSON.stringify(opts.body) : (opts.body as BodyInit),
    });
    if (res.status === 401) toLogin();
    if (!res.ok) return { data: null, error: new FunctionsHttpError(res) };
    const type = res.headers.get("content-type") ?? "";
    const data = type.includes("application/json") ? await res.json() : type.startsWith("text/") ? await res.text() : await res.blob();
    return { data: data as T, error: null };
  } catch (e) {
    return { data: null, error: e instanceof Error ? e : new Error(String(e)) };
  }
}

const storageUrl = (bucket: string, path = "") =>
  `/api/storage/${encodeURIComponent(bucket)}${path ? "/" + path.split("/").map(encodeURIComponent).join("/") : ""}`;

function bucket(name: string) {
  return {
    async upload(path: string, file: Blob | ArrayBuffer | Uint8Array, opts: { contentType?: string; upsert?: boolean } = {}) {
      const res = await fetch(storageUrl(name, path), {
        method: "PUT",
        credentials: "same-origin",
        headers: { "X-Embark-Data": "1", "Content-Type": opts.contentType || (file instanceof Blob ? file.type : "") || "application/octet-stream", "x-upsert": String(!!opts.upsert) },
        body: file as BodyInit,
      });
      const body = await res.json().catch(() => ({}));
      return res.ok ? { data: body.data, error: null } : { data: null, error: body.error ?? { message: `Upload failed (${res.status})` } };
    },
    async list(prefix = "") {
      const res = await fetch(`${storageUrl(name)}?list=${encodeURIComponent(prefix)}`, { credentials: "same-origin" });
      return res.ok ? await res.json() : { data: null, error: { message: `List failed (${res.status})` } };
    },
    async remove(paths: string[]) {
      const res = await fetch(storageUrl(name), { method: "POST", credentials: "same-origin", headers: DATA_HEADERS, body: JSON.stringify({ remove: paths }) });
      return res.ok ? await res.json() : { data: null, error: { message: `Remove failed (${res.status})` } };
    },
    getPublicUrl(path: string) {
      return { data: { publicUrl: storageUrl(name, path) } };
    },
  };
}

export const db = {
  from: (table: string) => new QueryBuilder({ table, action: "select", columns: "*" }, send),
  rpc: (fn: string, args: Record<string, unknown> = {}) => send({ rpc: fn, args }),
  functions: { invoke },
  storage: { from: bucket },
};

/** Builds the URL for a ported server function (for streaming callers that use fetch directly). */
export const functionUrl = (name: string) => `/api/fn/${encodeURIComponent(name)}`;
