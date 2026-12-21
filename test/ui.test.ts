import { describe, expect, test } from "bun:test";
import { formatBytes, formatDuration, formatInterval, relativeTime, shortId, healthLabel } from "../ui/src/format.ts";
import { parseRoute } from "../ui/src/router.ts";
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
    expect(parseRoute("#/connect")).toEqual({ name: "connect" });
    expect(parseRoute("#/databases/abc-123")).toEqual({ name: "database", id: "abc-123" });
    expect(parseRoute("#/storage")).toEqual({ name: "storage" });
    expect(parseRoute("#/alerts")).toEqual({ name: "alerts" });
    expect(parseRoute("#/settings")).toEqual({ name: "settings" });
    expect(parseRoute("#/nope")).toEqual({ name: "not-found" });
    expect(parseRoute("#/databases/")).toEqual({ name: "not-found" });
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
