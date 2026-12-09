// /api/storage/<bucket>/<path> (vercel.json rewrite → /api/storage?bucket=&path=): files formerly in Supabase Storage.
import { parseStoragePath, storageHandler } from "../server/api.js";
const handle = (request: Request) => { const { bucket, path } = parseStoragePath(new URL(request.url)); return storageHandler(request, bucket, path); };
export const GET = handle;
export const HEAD = handle;
export const PUT = handle;
export const POST = handle;
