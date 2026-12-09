// Vercel Routing Middleware: runs before every request (static files, rewrites and /api included).
// The gate itself lives in server/gate.ts so the Vite dev server enforces the same rules locally.
import { gate } from "./server/gate.js";

export default async function middleware(request: Request): Promise<Response | undefined> {
  return (await gate(request)) ?? undefined;
}
