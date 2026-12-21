import { describe, expect, test } from "bun:test";
import { formatBytes, formatDuration, formatInterval, relativeTime, shortId, healthLabel } from "../ui/src/format.ts";
import { parseRoute, resolveRoute } from "../ui/src/router.ts";
import { apiErrorMessage } from "../ui/src/api.ts";

describe("formatBytes", () => {
  test("null and zero", () => { expect(formatBytes(null)).toBe("—"); expect(formatBytes(0)).toBe("0 B"); });
  test("scales", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(21129)).toBe("20.6 KiB");
    expect(formatBytes(13.9 * 1024 * 1024)).toBe("13.9 MiB");
    expect(formatBytes(2.5 * 1024 ** 3)).toBe("2.50 GiB");
  });
});
describe("formatDuration", () => {
  test("ms/s/m", () => {
    expect(formatDuration(null)).toBe("—");
    expect(formatDuration(186)).toBe("186 ms");
    expect(formatDuration(1400)).toBe("1.4 s");
    expect(formatDuration(125000)).toBe("2m 05s");
  });
});
describe("formatInterval", () => {
  test("minutes/hours/days", () => {
    expect(formatInterval(15)).toBe("every 15 min");
    expect(formatInterval(60)).toBe("hourly");
    expect(formatInterval(360)).toBe("every 6 hours");
    expect(formatInterval(1440)).toBe("daily");
    expect(formatInterval(10080)).toBe("weekly");
  });
});
describe("relativeTime", () => {
  const now = new Date("2026-12-21T12:00:00Z");
  test("past/future/null", () => {
    expect(relativeTime(null, now)).toBe("never");
    expect(relativeTime("2026-12-21T11:59:30Z", now)).toBe("just now");
    expect(relativeTime("2026-12-21T11:45:00Z", now)).toBe("15 min ago");
    expect(relativeTime("2026-12-21T09:00:00Z", now)).toBe("3 hours ago");
    expect(relativeTime("2026-12-19T12:00:00Z", now)).toBe("2 days ago");
  });
});
describe("misc", () => {
  test("shortId", () => { expect(shortId("75b6639a-3074-477e-a14c-081815822884")).toBe("75b6639a"); });
  test("healthLabel never overclaims", () => {
    expect(healthLabel("healthy")).toBe("Verified");
    expect(healthLabel("degraded")).toBe("Needs attention");
    expect(healthLabel("failing")).toBe("Failing");
    expect(healthLabel("pending")).toBe("First backup pending");
    expect(healthLabel("paused")).toBe("Paused");
  });
});
describe("parseRoute", () => {
  test("routes", () => {
    expect(parseRoute("#/")).toEqual({ name: "overview" });
    expect(parseRoute("")).toEqual({ name: "overview" });
    expect(parseRoute("#/login")).toEqual({ name: "login" });
    expect(parseRoute("#/welcome")).toEqual({ name: "landing" });
    expect(parseRoute("#/databases")).toEqual({ name: "databases" });
    expect(parseRoute("#/connect")).toEqual({ name: "connect" });
    expect(parseRoute("#/databases/abc-123")).toEqual({ name: "database", id: "abc-123" });
    expect(parseRoute("#/storage")).toEqual({ name: "storage" });
    expect(parseRoute("#/docs")).toEqual({ name: "docs", page: "home" });
    expect(parseRoute("#/docs/api")).toEqual({ name: "docs", page: "api" });
    expect(parseRoute("#/integrations")).toEqual({ name: "integrations" });
    expect(parseRoute("#/databases/abc-123/settings")).toEqual({ name: "database", id: "abc-123", tab: "settings" });
    expect(parseRoute("#/alerts")).toEqual({ name: "alerts" });
    expect(parseRoute("#/settings")).toEqual({ name: "settings", section: "preferences" });
    expect(parseRoute("#/settings/team")).toEqual({ name: "settings", section: "team" });
    expect(parseRoute("#/settings/audit")).toEqual({ name: "settings", section: "audit" });
    expect(parseRoute("#/nope")).toEqual({ name: "not-found" });
    expect(parseRoute("#/databases/")).toEqual({ name: "databases" });
  });
});
describe("resolveRoute (landing stays reachable)", () => {
  test("signed in: landing renders, login redirects to dashboard", () => {
    expect(resolveRoute(parseRoute("#/welcome"), true)).toEqual({ kind: "render", route: { name: "landing" } });
    expect(resolveRoute(parseRoute("#/login"), true)).toEqual({ kind: "redirect", to: "#/" });
    expect(resolveRoute(parseRoute("#/"), true)).toEqual({ kind: "render", route: { name: "overview" } });
  });
  test("signed out: root and welcome render landing, app routes go to login", () => {
    expect(resolveRoute(parseRoute("#/"), false)).toEqual({ kind: "render", route: { name: "landing" } });
    expect(resolveRoute(parseRoute("#/welcome"), false)).toEqual({ kind: "render", route: { name: "landing" } });
    expect(resolveRoute(parseRoute("#/login"), false)).toEqual({ kind: "render", route: { name: "login" } });
    expect(resolveRoute(parseRoute("#/settings"), false)).toEqual({ kind: "redirect", to: "#/login" });
    expect(resolveRoute(parseRoute("#/docs/api"), false)).toEqual({ kind: "render", route: { name: "docs", page: "api" } });
  });
});
describe("apiErrorMessage", () => {
  test("extracts plain-words message", () => {
    expect(apiErrorMessage(401, { error: { code: "invalid_code", message: "That code is not right." } })).toBe("That code is not right.");
    expect(apiErrorMessage(500, null)).toContain("500");
    expect(apiErrorMessage(404, { nope: true })).toContain("404");
  });
});

import { filterPalette } from "../ui/src/palette.ts";
describe("filterPalette", () => {
  test("empty query lists all destinations", () => {
    expect(filterPalette("").length).toBe(9);
    expect(filterPalette("  ").length).toBe(9);
    expect(filterPalette("overview").map((i) => i.path)).toEqual(["#/"]);
    expect(filterPalette("databases").map((i) => i.path)).toContain("#/databases");
  });
  test("matches label and hint case-insensitively", () => {
    expect(filterPalette("STOR").map((i) => i.path)).toEqual(["#/storage"]);
    expect(filterPalette("webhooks").map((i) => i.path)).toEqual(["#/settings"]);
    expect(filterPalette("audit").map((i) => i.path)).toContain("#/settings/audit");
    expect(filterPalette("team").map((i) => i.path)).toContain("#/settings/team");
    expect(filterPalette("neon").map((i) => i.path)).toContain("#/integrations");
    expect(filterPalette("nope")).toEqual([]);
  });
});

import {
  CODE_LENGTH, applyBackspace, applyDigit, applyPaste, codeValue, emptyCode,
  isCompleteCode, resendRemainingSeconds,
} from "../ui/src/auth-code.ts";
describe("auth code entry (v3 auto-submit)", () => {
  test("typing fills left to right and completes at 6", () => {
    let s = emptyCode();
    for (const [i, d] of ["1","2","3","4","5"].entries()) {
      s = applyDigit(s, i, d);
      expect(isCompleteCode(s)).toBe(false);
    }
    s = applyDigit(s, 5, "6");
    expect(codeValue(s)).toBe("123456");
    expect(isCompleteCode(s)).toBe(true);
  });
  test("non-digits rejected, leading zeros preserved", () => {
    let s = applyDigit(emptyCode(), 0, "0");
    s = applyDigit(s, 1, "a");
    expect(codeValue(s)).toBe("0");
    s = applyDigit(s, 1, "0");
    expect(codeValue(s)).toBe("00");
  });
  test("paste full code or code embedded in text fills all", () => {
    expect(codeValue(applyPaste(emptyCode(), 0, "123456"))).toBe("123456");
    expect(isCompleteCode(applyPaste(emptyCode(), 0, "Your code is 123456."))).toBe(true);
    expect(codeValue(applyPaste(emptyCode(), 0, "12-34-56"))).toBe("123456");
  });
  test("paste partial fills from focus index, capped at 6", () => {
    const s = applyPaste(applyDigit(emptyCode(), 0, "9"), 1, "23456789");
    expect(codeValue(s)).toBe("923456");
    expect(s.length).toBe(CODE_LENGTH);
  });
  test("backspace clears current then steps back", () => {
    let s = applyPaste(emptyCode(), 0, "123");
    s = applyBackspace(s, 2);
    expect(codeValue(s)).toBe("12");
    s = applyBackspace(s, 2);
    expect(codeValue(s)).toBe("1");
  });
  test("resend cooldown counts down and floors at 0", () => {
    expect(resendRemainingSeconds(1000, 1000, 30)).toBe(30);
    expect(resendRemainingSeconds(1000, 16000, 30)).toBe(15);
    expect(resendRemainingSeconds(1000, 999999, 30)).toBe(0);
  });
});

import { createCache } from "../ui/src/cache.ts";
describe("api cache (snappy routes)", () => {
  test("fresh hit, stale after ttl, invalidate", () => {
    let now = 0;
    const cache = createCache(() => now);
    cache.set("dbs", [1], 1000);
    expect(cache.get("dbs")).toEqual([1]);
    now = 1001;
    expect(cache.get("dbs")).toBeUndefined();
    expect(cache.getStale("dbs")).toEqual([1]);
    cache.invalidate("dbs");
    expect(cache.getStale("dbs")).toBeUndefined();
  });
});

import { computeOverview } from "../ui/src/overview.ts";
describe("computeOverview (v12 metrics)", () => {
  const db = (health: string, extra: object = {}) => ({
    id: health, name: health, provider: "neon", postgresVersion: "16", intervalMinutes: 60,
    status: "watching", storageTargetId: null, health, lastBackupAt: null,
    lastSuccessfulBackupAt: null, lastVerifiedBackupAt: null, lastDumpDurationMs: null,
    sizeBytes: null, ...extra,
  }) as never;
  test("counts, storage, last proof, attention order", () => {
    const o = computeOverview([
      db("healthy", { sizeBytes: 100, lastVerifiedBackupAt: "2026-12-21T10:00:00Z" }),
      db("failing", { sizeBytes: 50 }),
      db("degraded", { lastVerifiedBackupAt: "2026-12-21T12:00:00Z" }),
      db("paused"),
    ], [{ status: "open" }, { status: "resolved" }, { status: "open" }] as never);
    expect(o.total).toBe(4); expect(o.verified).toBe(1); expect(o.failing).toBe(1);
    expect(o.attention).toBe(2); expect(o.openAlerts).toBe(2);
    expect(o.storageBytes).toBe(150);
    expect(o.lastProofAt).toBe("2026-12-21T12:00:00Z");
    expect(o.needsAttention.map((d: {health:string}) => d.health)).toEqual(["failing", "degraded"]);
    expect(o.byHealth).toEqual({ healthy: 1, degraded: 1, failing: 1, pending: 0, paused: 1 });
  });
  test("empty is honest zeroes", () => {
    const o = computeOverview([], []);
    expect(o).toMatchObject({ total: 0, verified: 0, storageBytes: 0, lastProofAt: null, openAlerts: 0 });
  });
});

