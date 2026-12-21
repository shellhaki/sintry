import { createApp } from "./api/app.ts";
import { createNeonDb } from "./db/index.ts";
import { parseEnv, type Env } from "./env.ts";
import { runSchedulerTick } from "./scheduler/index.ts";

/**
 * Cloudflare Workers entry point.
 *
 * - fetch: the /v1 API over the Neon serverless (HTTP) driver.
 * - scheduled: the backup scheduler tick over the direct connection string
 *   (cron trigger configured in wrangler.toml).
 *
 * The app is built once per isolate; env bindings are fixed for the life of
 * an isolate, so caching cannot serve one deployment's config to another.
 */

type RawEnv = Record<string, unknown>;

let cachedApp: ReturnType<typeof createApp> | undefined;
let cachedEnv: Env | undefined;

function envOf(raw: RawEnv): Env {
  cachedEnv ??= parseEnv(raw);
  return cachedEnv;
}

function appOf(raw: RawEnv): ReturnType<typeof createApp> {
  if (!cachedApp) {
    const env = envOf(raw);
    cachedApp = createApp({ db: createNeonDb(env.DATABASE_URL), env });
  }
  return cachedApp;
}

export default {
  async fetch(request: Request, env: RawEnv): Promise<Response> {
    return appOf(env).fetch(request);
  },

  async scheduled(
    _event: { scheduledTime: number; cron: string },
    env: RawEnv,
  ): Promise<void> {
    const parsed = envOf(env);
    const result = await runSchedulerTick(createNeonDb(parsed.DATABASE_URL_DIRECT), new Date(), { env: parsed });
    console.log(
      `scheduler tick: enqueued=${result.enqueued} skippedRunning=${result.skippedRunning}`,
    );
  },
};
