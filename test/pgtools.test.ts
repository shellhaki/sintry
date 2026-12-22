import { describe, expect, test } from "bun:test";
import {
  MAX_SUPPORTED_PG_MAJOR,
  parsePgMajor,
  pgDumpBinary,
  pgRestoreBinary,
} from "../src/worker/pgtools.ts";

describe("pg tool version selection", () => {
  test("supports every Neon major up to latest", () => {
    expect(MAX_SUPPORTED_PG_MAJOR).toBe(19);
    for (const major of [14, 15, 16, 17, 18, 19]) {
      expect(pgDumpBinary(`${major}.1`, "/pg")).toBe(`/pg/${major}/bin/pg_dump`);
    }
  });
  test("older servers use oldest bundled client, newer is clear error", () => {
    expect(pgDumpBinary("13.16", "/pg")).toBe("/pg/14/bin/pg_dump");
    expect(() => pgDumpBinary("20.0", "/pg")).toThrow(/Postgres 20.*up to 19/);
  });
  test("restore uses newest of backup and target majors", () => {
    expect(pgRestoreBinary("16.4", "19.0", "/pg")).toBe("/pg/19/bin/pg_restore");
    expect(pgRestoreBinary("19.0", "17.12", "/pg")).toBe("/pg/19/bin/pg_restore");
    expect(pgRestoreBinary("18.7", undefined, "/pg")).toBe("/pg/18/bin/pg_restore");
    expect(() => pgRestoreBinary("20.0", "20.0", "/pg")).toThrow(/up to 19/);
  });
  test("parses server_version shapes", () => {
    expect(parsePgMajor("17.12 (48557119)")).toBe(17);
    expect(parsePgMajor("19beta1")).toBe(19);
    expect(parsePgMajor("unknown")).toBeUndefined();
  });
});
