// Server only. The data client used by the ported functions (server/functions/*): the same call shapes as the
// supabase-js service-role client they were written for — .from(), .rpc(), .storage — executed directly
// against Redis in this process.
import { QueryBuilder } from "../../shared/db-builder.js";
import { Tx, execute } from "./engine.js";
import { callRpc } from "./rpc.js";
import { getBlob, listBlobs, publicUrl, putBlob, removeBlobs } from "./blobs.js";

async function toBytes(body: unknown): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (typeof Blob !== "undefined" && body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  throw new Error("Unsupported upload body");
}

export function createServerDb() {
  return {
    from: (table: string) => new QueryBuilder({ table, action: "select", columns: "*" }, (q) => execute(q, new Tx())),
    rpc: (name: string, args: Record<string, unknown> = {}) => callRpc(name, args, { service: true }),
    storage: {
      from: (bucket: string) => ({
        upload: async (path: string, body: unknown, opts: { contentType?: string; upsert?: boolean } = {}) =>
          putBlob(bucket, path, await toBytes(body), opts.contentType ?? (body as Blob)?.type ?? "application/octet-stream", !!opts.upsert),
        download: async (path: string) => {
          const b = await getBlob(bucket, path);
          return b ? { data: new Blob([b.bytes], { type: b.meta.contentType }), error: null } : { data: null, error: { message: "Object not found", statusCode: "404", error: "not_found" } };
        },
        list: (prefix = "") => listBlobs(bucket, prefix),
        remove: (paths: string[]) => removeBlobs(bucket, paths),
        getPublicUrl: (path: string) => ({ data: { publicUrl: publicUrl(bucket, path) } }),
      }),
    },
  };
}
