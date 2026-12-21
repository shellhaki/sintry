import { describe, expect, test } from "bun:test";
import { createApp } from "../src/api/app.ts";
import { parseEnv } from "../src/env.ts";
import { allowedOrigins, sessionCookieOptions } from "../src/deploy-config.ts";
import { resolveApiUrl } from "../ui/src/api-url.ts";

const baseEnv = {
  DATABASE_URL: "postgres://u:p@host-pooler.example.com/db?sslmode=require",
  DATABASE_URL_DIRECT: "postgres://u:p@host.example.com/db?sslmode=require",
  SINTRY_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
  SESSION_SECRET: "x".repeat(48),
};

describe("deploy split config", () => {
  test("APP_URL origin is allowed; explicit origins add, others do not", () => {
    const env = parseEnv({
      ...baseEnv,
      APP_URL: "https://sintry.nikka.boxd.sh",
      CORS_ALLOWED_ORIGINS: "https://preview.example.com, https://sintry.example.com/",
    });
    const origins = allowedOrigins(env);
    expect(origins.has("https://sintry.nikka.boxd.sh")).toBe(true);
    expect(origins.has("https://preview.example.com")).toBe(true);
    expect(origins.has("https://sintry.example.com")).toBe(true);
    expect(origins.has("https://evil.example.com")).toBe(false);
  });

  test("invalid CORS origin and cookie domain are rejected at env parse", () => {
    expect(() => parseEnv({ ...baseEnv, CORS_ALLOWED_ORIGINS: "not a url" })).toThrow();
    expect(() => parseEnv({ ...baseEnv, SESSION_COOKIE_DOMAIN: "https://example.com" })).toThrow();
    expect(() => parseEnv({ ...baseEnv, SESSION_COOKIE_DOMAIN: ".example.com/path" })).toThrow();
  });

  test("cookie options carry parent domain for api subdomain split", () => {
    const env = parseEnv({
      ...baseEnv,
      APP_URL: "https://sintry.nikka.boxd.sh",
      SESSION_COOKIE_DOMAIN: ".sintry.nikka.boxd.sh",
    });
    expect(sessionCookieOptions(env)).toMatchObject({
      httpOnly: true,
      path: "/",
      sameSite: "Lax",
      secure: true,
      domain: ".sintry.nikka.boxd.sh",
    });
  });

  test("preflight from frontend origin succeeds with credentials; evil origin gets no CORS", async () => {
    const env = parseEnv({ ...baseEnv, APP_URL: "https://sintry.nikka.boxd.sh" });
    const app = createApp({ db: { query: async () => [{ ok: 1 }] } as never, env });
    const ok = await app.request("https://api.sintry.nikka.boxd.sh/v1/me", {
      method: "OPTIONS",
      headers: {
        origin: "https://sintry.nikka.boxd.sh",
        "access-control-request-method": "GET",
      },
    });
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe("https://sintry.nikka.boxd.sh");
    expect(ok.headers.get("access-control-allow-credentials")).toBe("true");

    const evil = await app.request("https://api.sintry.nikka.boxd.sh/v1/me", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example.com", "access-control-request-method": "GET" },
    });
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("actual cross-origin response carries CORS headers even on 401", async () => {
    const env = parseEnv({ ...baseEnv, APP_URL: "https://sintry.nikka.boxd.sh" });
    const app = createApp({ db: { query: async () => [{ ok: 1 }] } as never, env });
    const res = await app.request("https://api.sintry.nikka.boxd.sh/v1/me", {
      headers: { origin: "https://sintry.nikka.boxd.sh" },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://sintry.nikka.boxd.sh");
    expect(res.headers.get("vary")).toContain("Origin");
  });

  test("api url resolution: same-origin default, absolute base in production split", () => {
    expect(resolveApiUrl("/v1/me", "")).toBe("/v1/me");
    expect(resolveApiUrl("/v1/me", "https://api.sintry.nikka.boxd.sh")).toBe(
      "https://api.sintry.nikka.boxd.sh/v1/me",
    );
    expect(resolveApiUrl("/v1/me", "https://api.sintry.nikka.boxd.sh/")).toBe(
      "https://api.sintry.nikka.boxd.sh/v1/me",
    );
  });
});
