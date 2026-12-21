import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RETENTION,
  selectPrunable,
  type RetainableBackup,
} from "../src/scheduler/index.ts";

// Monday 2026-12-21 12:00 UTC. Default policy: keep all <24h, newest per
// day <7d, newest per ISO week <4w, newest per month <6 calendar months
// (cutoff 2026-06-21 12:00 UTC), delete older.
const NOW = new Date("2026-12-21T12:00:00.000Z");

function b(
  id: string,
  createdAt: string,
  opts?: { status?: string; verified?: boolean },
): RetainableBackup {
  return {
    id,
    createdAt: new Date(createdAt),
    status: opts?.status ?? "succeeded",
    verified: opts?.verified ?? false,
  };
}

describe("selectPrunable", () => {
  test("empty input prunes nothing", () => {
    expect(selectPrunable([], NOW)).toEqual([]);
  });

  test("keeps every backup younger than 24h, even same-day multiples", () => {
    const backups = [
      b("a", "2026-12-21T11:59:00Z"),
      b("c", "2026-12-21T00:01:00Z"),
      b("d", "2026-12-20T12:00:01Z"), // 23:59:59 old
    ];
    expect(selectPrunable(backups, NOW)).toEqual([]);
  });

  test("keeps future-dated backups (clock skew)", () => {
    expect(selectPrunable([b("a", "2026-12-22T00:00:00Z")], NOW)).toEqual([]);
  });

  test("exactly 24h old leaves the keep-all tier and competes per day", () => {
    const backups = [
      b("newer-same-day", "2026-12-20T13:00:00Z"), // 23h, keep-all
      b("exactly-24h", "2026-12-20T12:00:00Z"), // daily winner for Dec 20
      b("older-same-day", "2026-12-20T11:00:00Z"), // loses Dec 20
    ];
    expect(selectPrunable(backups, NOW)).toEqual(["older-same-day"]);
  });

  test("daily tier keeps only the newest per UTC day", () => {
    const backups = [
      b("dec18-09", "2026-12-18T09:00:00Z"),
      b("dec18-11", "2026-12-18T11:00:00Z"),
      b("dec18-10", "2026-12-18T10:00:00Z"),
      b("dec17-09", "2026-12-17T09:00:00Z"),
    ];
    expect(selectPrunable(backups, NOW)).toEqual(["dec18-09", "dec18-10"]);
  });

  test("exactly 7 days old leaves the daily tier for the weekly tier", () => {
    // Dec 14 is exactly 7d old (Mon, ISO W51); Dec 13 is 8d (Sun, W50).
    // In the daily tier Dec 14 would win its day outright; in the weekly
    // tier it must beat Dec 15... which is 6d old and still daily, so use
    // a second W51 backup: Dec 14 12:00 vs a hypothetical newer W51 entry
    // cannot exist without being <7d. Instead: two backups on Dec 13 (W50)
    // plus Dec 14: Dec 14 kept (W51 winner), older Dec 13 pruned.
    const backups = [
      b("dec14-exactly-7d", "2026-12-14T12:00:00Z"),
      b("dec13-late", "2026-12-13T23:00:00Z"),
      b("dec13-early", "2026-12-13T01:00:00Z"),
    ];
    expect(selectPrunable(backups, NOW)).toEqual(["dec13-early"]);
  });

  test("weekly tier keeps only the newest per ISO week", () => {
    // Dec 7, 9, 11, 13 are all ISO week 2026-W50 (Mon Dec 7 - Sun Dec 13).
    const backups = [
      b("dec07", "2026-12-07T10:00:00Z"),
      b("dec09", "2026-12-09T10:00:00Z"),
      b("dec11", "2026-12-11T10:00:00Z"),
      b("dec13", "2026-12-13T10:00:00Z"),
      b("nov30", "2026-11-30T10:00:00Z"), // W49, kept
    ];
    expect(selectPrunable(backups, NOW)).toEqual(["dec07", "dec09", "dec11"]);
  });

  test("ISO week year boundary: Dec 29 2025 and Jan 1 2026 share 2026-W01", () => {
    const now = new Date("2026-01-20T12:00:00.000Z"); // weekly tier for both
    const backups = [
      b("dec29", "2025-12-29T10:00:00Z"),
      b("jan01", "2026-01-01T10:00:00Z"),
    ];
    expect(selectPrunable(backups, now)).toEqual(["dec29"]);
  });

  test("exactly 4 weeks old leaves the weekly tier for the monthly tier", () => {
    // Nov 23 12:00 is exactly 28d old: monthly tier, wins November.
    // Nov 23 13:00 is 27d23h: weekly tier (W48), loses to Nov 24.
    // Nov 10 is monthly tier, loses November to Nov 23 12:00.
    const backups = [
      b("nov23-exactly-4w", "2026-11-23T12:00:00Z"),
      b("nov23-weekly", "2026-11-23T13:00:00Z"),
      b("nov24-weekly-winner", "2026-11-24T10:00:00Z"),
      b("nov10-monthly", "2026-11-10T10:00:00Z"),
    ];
    expect(selectPrunable(backups, NOW)).toEqual([
      "nov10-monthly",
      "nov23-weekly",
    ]);
  });

  test("monthly tier keeps only the newest per UTC month", () => {
    const backups = [
      b("aug05", "2026-08-05T10:00:00Z"),
      b("aug20", "2026-08-20T10:00:00Z"),
      b("sep01", "2026-09-01T10:00:00Z"),
      b("oct31", "2026-10-31T23:59:00Z"),
    ];
    expect(selectPrunable(backups, NOW)).toEqual(["aug05"]);
  });

  test("exactly 6 calendar months old is kept; older is pruned", () => {
    const backups = [
      b("jun21-exactly-6m", "2026-06-21T12:00:00Z"),
      b("jun21-1s-older", "2026-06-21T11:59:59Z"),
      b("may15", "2026-05-15T10:00:00Z"),
    ];
    expect(selectPrunable(backups, NOW)).toEqual(["may15", "jun21-1s-older"]);
  });

  test("6-month cutoff clamps to month end (Mar 31 -> Sep 30)", () => {
    const now = new Date("2026-03-31T12:00:00.000Z");
    expect(
      selectPrunable([b("sep30", "2025-09-30T12:00:00Z")], now),
    ).toEqual([]);
    expect(
      selectPrunable([b("sep29", "2025-09-29T12:00:00Z")], now),
    ).toEqual(["sep29"]);
  });

  test("newest verified backup is never pruned, even past every tier", () => {
    const backups = [
      b("recent", "2026-12-21T10:00:00Z"),
      b("old-verified", "2026-05-01T10:00:00Z", { verified: true }),
      b("old-unverified", "2026-05-02T10:00:00Z"),
    ];
    expect(selectPrunable(backups, NOW)).toEqual(["old-unverified"]);
  });

  test("a lone old verified backup is kept", () => {
    const backups = [b("only", "2025-01-01T00:00:00Z", { verified: true })];
    expect(selectPrunable(backups, NOW)).toEqual([]);
  });

  test("protecting the newest verified does not un-keep the tier winner", () => {
    const backups = [
      b("recent", "2026-12-21T10:00:00Z"),
      b("aug20-winner", "2026-08-20T10:00:00Z"),
      b("aug05-verified", "2026-08-05T10:00:00Z", { verified: true }),
    ];
    expect(selectPrunable(backups, NOW)).toEqual([]);
  });

  test("an older verified backup is prunable once a newer verified exists", () => {
    const backups = [
      b("new-verified", "2026-12-20T10:00:00Z", { verified: true }),
      b("old-verified", "2026-05-01T10:00:00Z", { verified: true }),
    ];
    expect(selectPrunable(backups, NOW)).toEqual(["old-verified"]);
  });

  test("non-succeeded backups are never selected", () => {
    const backups = [
      b("failed-old", "2026-01-01T10:00:00Z", { status: "failed" }),
      b("running-old", "2026-01-02T10:00:00Z", { status: "running" }),
      b("queued-old", "2026-01-03T10:00:00Z", { status: "queued" }),
      b("pruned-old", "2026-01-04T10:00:00Z", { status: "pruned" }),
    ];
    expect(selectPrunable(backups, NOW)).toEqual([]);
  });

  test("a failed backup does not take a daily tier slot", () => {
    const backups = [
      b("dec18-failed-late", "2026-12-18T23:00:00Z", { status: "failed" }),
      b("dec18-10", "2026-12-18T10:00:00Z"),
      b("dec18-09", "2026-12-18T09:00:00Z"),
    ];
    expect(selectPrunable(backups, NOW)).toEqual(["dec18-09"]);
  });

  test("same-timestamp ties break deterministically by id", () => {
    const backups = [
      b("bbb", "2026-12-18T10:00:00Z"),
      b("aaa", "2026-12-18T10:00:00Z"),
    ];
    expect(selectPrunable(backups, NOW)).toEqual(["bbb"]);
    expect(selectPrunable([...backups].reverse(), NOW)).toEqual(["bbb"]);
  });

  test("result is oldest-first regardless of input order", () => {
    const backups = [
      b("dec18-10", "2026-12-18T10:00:00Z"),
      b("aug05", "2026-08-05T10:00:00Z"),
      b("aug20", "2026-08-20T10:00:00Z"),
      b("dec18-11", "2026-12-18T11:00:00Z"),
      b("may01", "2026-05-01T10:00:00Z"),
    ];
    expect(selectPrunable(backups, NOW)).toEqual([
      "may01",
      "aug05",
      "dec18-10",
    ]);
  });

  test("custom policy shrinks every tier", () => {
    const policy = { keepAllHours: 1, dailyDays: 2, weeklyWeeks: 1, monthlyMonths: 1 };
    const backups = [
      b("30m", "2026-12-21T11:30:00Z"), // keep-all
      b("2h", "2026-12-21T10:00:00Z"), // daily winner Dec 21
      b("3h", "2026-12-21T09:00:00Z"), // loses Dec 21
      b("dec10", "2026-12-10T10:00:00Z"), // monthly winner Dec... loses
      // December monthly slot to nothing newer in monthly tier: Dec 21
      // backups are in keep-all/daily tiers, so dec10 wins December.
      b("nov01", "2026-11-01T10:00:00Z"), // older than 1 month: pruned
    ];
    expect(selectPrunable(backups, NOW, policy)).toEqual(["nov01", "3h"]);
  });

  test("default policy matches the spec shape", () => {
    expect(DEFAULT_RETENTION).toEqual({
      keepAllHours: 24,
      dailyDays: 7,
      weeklyWeeks: 4,
      monthlyMonths: 6,
    });
  });
});
