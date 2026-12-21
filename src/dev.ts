import { createApp } from "./api/app.ts";
import { createTcpDb } from "./db/index.ts";
import { parseEnv } from "./env.ts";

/**
 * Local dev server (Bun): same API as the Worker, but over a TCP Postgres
 * connection from process.env, plus the dashboard SPA from public/ served
 * same-origin (mirrors Workers static assets in production). Run
 * `bun run build:ui` first, then `bun run dev`. Secrets come from the
 * environment (Envi); nothing is read from files here.
 */
const env = parseEnv(process.env);
const port = Number(env.PORT ?? "8787");
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be a valid port number");
}

const app = createApp({ db: createTcpDb(env.DATABASE_URL), env });

const STATIC: Record<string, string> = {
  "/": "public/index.html",
  "/index.html": "public/index.html",
  "/app.js": "public/app.js",
  "/styles.css": "public/styles.css",
  "/favicon.svg": "public/favicon.svg",
};

Bun.serve({
  port,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/v1/") || path === "/health") return app.fetch(request);
    // Self-hosted fonts/assets (basename only, no traversal).
    const font = path.match(/^\/fonts\/([A-Za-z0-9._-]+\.(?:woff2|txt))$/);
    const asset = path.match(/^\/assets\/([A-Za-z0-9._-]+\.(?:webp|svg|png|jpg))$/);
    const file = font ? `public/fonts/${font[1]}`
      : asset ? `public/assets/${asset[1]}` : STATIC[path];
    if (file) {
      const handle = Bun.file(file);
      if (await handle.exists()) return new Response(handle);
      if (font || asset) return new Response("Not found", { status: 404 });
      return new Response("Dashboard not built. Run: bun run build:ui", { status: 503 });
    }
    // SPA fallback for unknown non-API paths, like Workers assets.
    const index = Bun.file("public/index.html");
    if (await index.exists()) return new Response(index);
    return app.fetch(request);
  },
});
console.log(`sintry api + dashboard (dev) listening on http://localhost:${port}`);
