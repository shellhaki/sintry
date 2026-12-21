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
    expect(parseRoute("#/connect")).toEqual({ name: "connect" });
    expect(parseRoute("#/databases/abc-123")).toEqual({ name: "database", id: "abc-123" });
    expect(parseRoute("#/storage")).toEqual({ name: "storage" });
    expect(parseRoute("#/alerts")).toEqual({ name: "alerts" });
    expect(parseRoute("#/settings")).toEqual({ name: "settings" });
    expect(parseRoute("#/nope")).toEqual({ name: "not-found" });
    expect(parseRoute("#/databases/")).toEqual({ name: "not-found" });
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
    expect(filterPalette("").length).toBe(5);
    expect(filterPalette("  ").length).toBe(5);
  });
  test("matches label and hint case-insensitively", () => {
    expect(filterPalette("STOR").map((i) => i.path)).toEqual(["#/storage"]);
    expect(filterPalette("webhooks").map((i) => i.path)).toEqual(["#/settings"]);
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
