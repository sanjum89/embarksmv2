// Server only. File storage (replaces the Supabase Storage buckets) in the same Redis namespace:
//   embarksmv2:blob:<bucket>                 hash  <path> → {contentType, size, chunks, etag, created_at, updated_at}
//   embarksmv2:blobdata:<bucket>:<path>      hash  <chunk index> → base64 (≤ 768 KB of file per chunk)
// Files are served same-origin at /api/storage/<bucket>/<path>, behind the site session like everything else.
import { createHash } from "node:crypto";
import { PREFIX, getKv, type Kv, type KvCommand } from "./kv.js";

export const BUCKETS = new Set(["logos", "embarksmv2-logos", "podcast-audio"]);
const CHUNK = 768 * 1024;
const metaKey = (b: string) => `${PREFIX}blob:${b}`;
const dataKey = (b: string, p: string) => `${PREFIX}blobdata:${b}:${p}`;

export type BlobMeta = { contentType: string; size: number; chunks: number; etag: string; created_at: string; updated_at: string };
export type StorageError = { message: string; statusCode: string; error: string };

export const publicUrl = (bucket: string, path: string) =>
  `/api/storage/${encodeURIComponent(bucket)}/${path.split("/").map(encodeURIComponent).join("/")}`;

export function validPath(bucket: string, path: string): boolean {
  return BUCKETS.has(bucket) && !!path && path.length <= 512 && !path.split("/").some((s) => !s || s === "." || s === "..");
}

const sErr = (statusCode: string, message: string): StorageError => ({ statusCode, message, error: message });

export async function putBlob(bucket: string, path: string, bytes: Uint8Array, contentType: string, upsert: boolean, kv: Kv = getKv()) {
  if (!validPath(bucket, path)) return { data: null, error: sErr("400", "Invalid bucket or path") };
  const existing = (await kv.command(["HGET", metaKey(bucket), path])) as string | null;
  if (existing && !upsert) return { data: null, error: sErr("409", "The resource already exists") };
  const now = new Date().toISOString();
  const chunks = Math.max(1, Math.ceil(bytes.length / CHUNK));
  const meta: BlobMeta = {
    contentType: contentType || "application/octet-stream",
    size: bytes.length,
    chunks,
    etag: createHash("sha256").update(bytes).digest("hex").slice(0, 32),
    created_at: existing ? (JSON.parse(existing) as BlobMeta).created_at : now,
    updated_at: now,
  };
  // Write chunks first, then the metadata that makes the file visible.
  await kv.command(["DEL", dataKey(bucket, path)]);
  for (let i = 0; i < chunks; i++)
    await kv.command(["HSET", dataKey(bucket, path), String(i), Buffer.from(bytes.subarray(i * CHUNK, (i + 1) * CHUNK)).toString("base64")]);
  await kv.command(["HSET", metaKey(bucket), path, JSON.stringify(meta)]);
  return { data: { path, id: meta.etag, fullPath: `${bucket}/${path}` }, error: null };
}

export async function getBlob(bucket: string, path: string, kv: Kv = getKv()): Promise<{ meta: BlobMeta; bytes: Buffer } | null> {
  if (!validPath(bucket, path)) return null;
  const raw = (await kv.command(["HGET", metaKey(bucket), path])) as string | null;
  if (!raw) return null;
  const meta = JSON.parse(raw) as BlobMeta;
  const parts = (await kv.pipeline(Array.from({ length: meta.chunks }, (_, i) => ["HGET", dataKey(bucket, path), String(i)] as KvCommand))) as (string | null)[];
  if (parts.some((p) => p == null)) return null;
  return { meta, bytes: Buffer.concat(parts.map((p) => Buffer.from(p!, "base64"))) };
}

export async function headBlob(bucket: string, path: string, kv: Kv = getKv()): Promise<BlobMeta | null> {
  if (!validPath(bucket, path)) return null;
  const raw = (await kv.command(["HGET", metaKey(bucket), path])) as string | null;
  return raw ? (JSON.parse(raw) as BlobMeta) : null;
}

/** Supabase-style list of one folder level. */
export async function listBlobs(bucket: string, prefix = "", kv: Kv = getKv()) {
  if (!BUCKETS.has(bucket)) return { data: null, error: sErr("404", "Bucket not found") };
  const flat = (await kv.command(["HGETALL", metaKey(bucket)])) as string[];
  const dir = prefix.replace(/^\/|\/$/g, "");
  const base = dir ? dir + "/" : "";
  const files: unknown[] = [];
  const folders = new Set<string>();
  for (let i = 0; i < flat.length; i += 2) {
    const p = flat[i];
    if (!p.startsWith(base)) continue;
    const rest = p.slice(base.length);
    if (rest.includes("/")) { folders.add(rest.split("/")[0]); continue; }
    const m = JSON.parse(flat[i + 1]) as BlobMeta;
    files.push({ name: rest, id: m.etag, created_at: m.created_at, updated_at: m.updated_at, last_accessed_at: m.updated_at, metadata: { size: m.size, mimetype: m.contentType, eTag: `"${m.etag}"` } });
  }
  const out = [...[...folders].sort().map((name) => ({ name, id: null, created_at: null, updated_at: null, metadata: null })), ...files.sort((a, b) => String((a as { name: string }).name).localeCompare((b as { name: string }).name))];
  return { data: out, error: null };
}

export async function removeBlobs(bucket: string, paths: string[], kv: Kv = getKv()) {
  if (!BUCKETS.has(bucket)) return { data: null, error: sErr("404", "Bucket not found") };
  const valid = paths.filter((p) => validPath(bucket, p));
  const metas = valid.length ? ((await kv.command(["HMGET", metaKey(bucket), ...valid])) as (string | null)[]) : [];
  const gone = valid.filter((_, i) => metas[i]);
  if (gone.length) {
    await kv.pipeline([["HDEL", metaKey(bucket), ...gone], ...gone.map((p) => ["DEL", dataKey(bucket, p)] as KvCommand)]);
  }
  return { data: gone.map((p) => ({ name: p, bucket_id: bucket })), error: null };
}
