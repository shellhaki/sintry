import type { Env } from "./env.ts";

/**
 * Deploy-split configuration: frontend on one origin
 * (https://sintry.nikka.boxd.sh), API on a sibling subdomain
 * (https://api.sintry.nikka.boxd.sh). Same-site, so the session cookie
 * keeps SameSite=Lax; it just needs a parent Domain so both hosts see it,
 * and the API needs credentialed CORS for the exact frontend origin(s).
 * Same-origin preview/dev keeps working with none of this set.
 */

export function allowedOrigins(env: Env): Set<string> {
  const origins = new Set<string>();
  if (env.APP_URL) {
    try {
      origins.add(new URL(env.APP_URL).origin);
    } catch {
      // env schema already validates APP_URL; ignore defensively
    }
  }
  for (const entry of (env.CORS_ALLOWED_ORIGINS ?? "").split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      origins.add(new URL(trimmed).origin);
    } catch {
      // env schema rejects invalid entries before this runs
    }
  }
  return origins;
}

export interface SessionCookieOptions {
  httpOnly: true;
  path: "/";
  sameSite: "Lax";
  secure: boolean;
  domain?: string;
}

export function sessionCookieOptions(env: Env): SessionCookieOptions {
  return {
    httpOnly: true,
    path: "/",
    sameSite: "Lax",
    secure: !(env.APP_URL ?? "").startsWith("http://"),
    ...(env.SESSION_COOKIE_DOMAIN ? { domain: env.SESSION_COOKIE_DOMAIN } : {}),
  };
}
