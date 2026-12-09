// Access gate, run before every request (Vercel Routing Middleware in production, a Vite plugin locally).
// Like Acme Embark it covers the whole site — index.html, the JS bundle (which carries the Supabase URL
// and publishable key), assets and /api — so nothing loads without a valid site session.
import { hasValidSession, isConfigured } from "./session.js";

// Exact paths reachable without a session: the self-contained login/logout pages and their icons.
export const OPEN_PATHS = new Set(["/login", "/logout", "/favicon.ico", "/favicon.svg", "/robots.txt"]);

const noStore = { "Cache-Control": "no-store" };

/** Returns a Response to block the request, or null to let it through. */
export async function gate(request: Request): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (OPEN_PATHS.has(pathname)) return null;
  if (!isConfigured()) return new Response("Site protection is not configured.", { status: 503, headers: noStore });
  if (await hasValidSession(request)) return null;

  if (pathname === "/api" || pathname.startsWith("/api/")) {
    return new Response(JSON.stringify({ error: "Not signed in" }), {
      status: 401,
      headers: { ...noStore, "Content-Type": "application/json" },
    });
  }
  const isDocument =
    request.headers.get("sec-fetch-dest") === "document" || (request.headers.get("accept") ?? "").includes("text/html");
  if (isDocument && (request.method === "GET" || request.method === "HEAD")) {
    return new Response(null, { status: 303, headers: { ...noStore, Location: new URL("/login", request.url).toString() } });
  }
  return new Response(null, { status: 401, headers: noStore });
}
