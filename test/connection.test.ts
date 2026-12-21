import { describe, expect, test } from "bun:test";
import { parseConnectionString } from "../src/connection.ts";
import { SintryError } from "../src/contracts.ts";

const SECRET = "super-secret-password";

describe("parseConnectionString provider detection", () => {
  test("detects a Neon direct connection with no warnings", () => {
    const parsed = parseConnectionString(
      `postgres://sintry_backup:${SECRET}@ep-cool-rain-123456.eu-central-1.aws.neon.tech/neondb?sslmode=require`,
    );
    expect(parsed.provider).toBe("neon");
    expect(parsed.host).toBe("ep-cool-rain-123456.eu-central-1.aws.neon.tech");
    expect(parsed.port).toBe(5432);
    expect(parsed.database).toBe("neondb");
    expect(parsed.username).toBe("sintry_backup");
    expect(parsed.sslmode).toBe("require");
    expect(parsed.warnings).toEqual([]);
  });

  test("warns on a Neon pooler host and names the fix", () => {
    const parsed = parseConnectionString(
      `postgresql://sintry_backup:${SECRET}@ep-cool-rain-123456-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require`,
    );
    expect(parsed.provider).toBe("neon");
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toContain("-pooler");
    expect(parsed.warnings[0]).toContain("direct");
  });

  test("detects a Supabase direct connection", () => {
    const parsed = parseConnectionString(
      `postgres://postgres:${SECRET}@db.abcdefghijklmnopqrst.supabase.co:5432/postgres?sslmode=require`,
    );
    expect(parsed.provider).toBe("supabase");
    expect(parsed.warnings).toEqual([]);
  });

  test("warns on the Supabase transaction-mode pooler (port 6543)", () => {
    const parsed = parseConnectionString(
      `postgres://postgres.abcdefghijklmnopqrst:${SECRET}@aws-0-eu-central-1.pooler.supabase.com:6543/postgres?sslmode=require`,
    );
    expect(parsed.provider).toBe("supabase");
    expect(parsed.port).toBe(6543);
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toContain("6543");
    expect(parsed.warnings[0]).toContain("session-mode");
  });

  test("accepts the Supabase session-mode pooler (port 5432) without a pooler warning", () => {
    const parsed = parseConnectionString(
      `postgres://postgres.abcdefghijklmnopqrst:${SECRET}@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?sslmode=require`,
    );
    expect(parsed.provider).toBe("supabase");
    expect(parsed.warnings).toEqual([]);
  });

  test("treats any other host as generic", () => {
    const parsed = parseConnectionString(
      `postgres://sintry_backup:${SECRET}@db.example.com:5433/app?sslmode=verify-full`,
    );
    expect(parsed.provider).toBe("generic");
    expect(parsed.port).toBe(5433);
    expect(parsed.warnings).toEqual([]);
  });
});

describe("parseConnectionString warnings", () => {
  test("warns when sslmode is missing", () => {
    const parsed = parseConnectionString(`postgres://u:${SECRET}@db.example.com/app`);
    expect(parsed.sslmode).toBeNull();
    expect(parsed.warnings.some((w) => w.includes("sslmode=require"))).toBe(true);
  });

  test("warns when sslmode=disable", () => {
    const parsed = parseConnectionString(`postgres://u:${SECRET}@db.example.com/app?sslmode=disable`);
    expect(parsed.warnings.some((w) => w.includes("sslmode=disable"))).toBe(true);
  });

  test("warns when sslmode=prefer", () => {
    const parsed = parseConnectionString(`postgres://u:${SECRET}@db.example.com/app?sslmode=prefer`);
    expect(parsed.warnings.some((w) => w.includes("does not guarantee"))).toBe(true);
  });

  test("warns on localhost", () => {
    const parsed = parseConnectionString(`postgres://u:${SECRET}@localhost:5432/app?sslmode=require`);
    expect(parsed.warnings.some((w) => w.includes("localhost"))).toBe(true);
  });

  test("warns when there is no password", () => {
    const parsed = parseConnectionString("postgres://u@db.example.com/app?sslmode=require");
    expect(parsed.warnings.some((w) => w.includes("no password"))).toBe(true);
  });

  test("never includes the password in warnings", () => {
    const parsed = parseConnectionString(
      `postgres://u:${SECRET}@ep-x-pooler.aws.neon.tech/db`,
    );
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
  });
});

describe("parseConnectionString rejects bad input in plain words", () => {
  const bad: Array<[string, string]> = [
    ["mysql://u:p@db.example.com/app", "does not look like a Postgres"],
    ["not a connection string", "does not look like a Postgres"],
    ["", "does not look like a Postgres"],
    [`postgres://u:${SECRET}@/app`, "could not be read"],
    [`postgres://:${SECRET}@db.example.com/app`, "no username"],
    [`postgres://u:${SECRET}@db.example.com/`, "does not name a database"],
    [`postgres://u:${SECRET}@db.example.com`, "does not name a database"],
  ];

  for (const [input, fragment] of bad) {
    test(`rejects ${JSON.stringify(input.slice(0, 40))}`, () => {
      let caught: unknown;
      try {
        parseConnectionString(input);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SintryError);
      const err = caught as SintryError;
      expect(err.status).toBe(400);
      expect(err.message).toContain(fragment);
      expect(err.message).not.toContain(SECRET);
    });
  }

  test("decodes percent-encoded username and database", () => {
    const parsed = parseConnectionString(
      `postgres://user%40corp:${SECRET}@db.example.com/my%20db?sslmode=require`,
    );
    expect(parsed.username).toBe("user@corp");
    expect(parsed.database).toBe("my db");
  });
});
