import { createApp } from "./api/app.ts";
import { createTcpDb } from "./db/index.ts";
import { parseEnv } from "./env.ts";

/**
 * Local dev server (Bun): same API as the Worker, but over a TCP Postgres
 * connection from process.env. Run with `bun run dev`. Secrets come from the
 * environment (Envi); nothing is read from files here.
 */
const env = parseEnv(process.env);
const port = Number(env.PORT ?? "8787");
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be a valid port number");
}

const app = createApp({ db: createTcpDb(env.DATABASE_URL), env });

Bun.serve({ port, fetch: app.fetch });
console.log(`sintry api (dev) listening on http://localhost:${port}`);
