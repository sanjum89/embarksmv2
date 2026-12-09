import { defineConfig, loadEnv, type Plugin, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import type { IncomingMessage, ServerResponse } from "node:http";

// Local dev runs the same site-password gate and /login, /logout, /api handlers as Vercel
// (server/gate.ts, server/handlers.ts), so nothing — not even the JS bundle — is served without a session.
function siteAuth(): Plugin {
  const toRequest = async (req: IncomingMessage, readBody: boolean): Promise<Request> => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    headers.set("x-real-ip", req.socket.remoteAddress ?? "local");
    let body: Buffer | undefined;
    if (readBody && req.method !== "GET" && req.method !== "HEAD") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      body = Buffer.concat(chunks);
    }
    return new Request(url, { method: req.method, headers, body });
  };
  const send = async (res: ServerResponse, response: Response) => {
    res.statusCode = response.status;
    response.headers.forEach((v, k) => res.setHeader(k, v));
    res.end(Buffer.from(await response.arrayBuffer()));
  };
  return {
    name: "site-auth",
    configureServer(server: ViteDevServer) {
      server.middlewares.use(async (req, res, next) => {
        try {
          const { gate } = await server.ssrLoadModule("/server/gate.ts");
          const { route } = await server.ssrLoadModule("/server/handlers.ts");
          const path = (req.url ?? "/").split("?")[0];
          const needsBody = path === "/login" || path === "/logout" || path.startsWith("/api/");
          const request = await toRequest(req, needsBody);
          const blocked = await gate(request);
          if (blocked) return send(res, blocked);
          const handled = needsBody ? await route(request) : null;
          if (handled) return send(res, handled);
          next();
        } catch (err) {
          next(err);
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  // Server-side secrets (SITE_PASSWORD_HASH, SESSION_SECRET, SUPABASE_SITE_USER_*) for the dev handlers.
  // Only VITE_* variables are ever exposed to the browser bundle.
  if (mode !== "test") Object.assign(process.env, loadEnv(mode, process.cwd(), ""), { ...process.env });
  return {
    server: {
      host: "::",
      port: 8080,
      hmr: {
        overlay: false,
      },
    },
    plugins: [react(), siteAuth()],
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "./src"),
      },
    },
  };
});
