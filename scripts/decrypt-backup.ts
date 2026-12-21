#!/usr/bin/env bun
/**
 * Decrypt a Sintry backup without Sintry (the exit path).
 *
 *   SINTRY_MASTER_KEY=<base64 master key> bun run scripts/decrypt-backup.ts \
 *     --manifest <backup.manifest.json> \
 *     --input <backup.dump.gz.enc> \
 *     --output <backup.dump>
 *
 * The manifest comes from GET /v1/backups/:id/manifest (owner only) or the
 * `<objectKey>.manifest.json` sidecar written next to every backup object
 * in your bucket. The output is a pg_dump custom-format file:
 *   pg_restore --dbname=postgres://... backup.dump
 *
 * The master key is read from the environment only, never from argv.
 */
import { decryptBackupBytes } from "../src/decrypt-backup.ts";

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function main(): Promise<void> {
  const manifestPath = arg("manifest");
  const inputPath = arg("input");
  const outputPath = arg("output");
  const masterKey = process.env.SINTRY_MASTER_KEY;
  if (!manifestPath || !inputPath || !outputPath) {
    console.error(
      "Usage: SINTRY_MASTER_KEY=... bun run scripts/decrypt-backup.ts " +
        "--manifest <manifest.json> --input <backup.dump.gz.enc> --output <backup.dump>",
    );
    process.exit(2);
  }
  if (!masterKey) {
    console.error("SINTRY_MASTER_KEY is not set. Export your Sintry master key and re-run.");
    process.exit(2);
  }
  const manifest = JSON.parse(await Bun.file(manifestPath).text()) as unknown;
  const encrypted = new Uint8Array(await Bun.file(inputPath).arrayBuffer());
  const plain = await decryptBackupBytes(manifest, encrypted, masterKey);
  await Bun.write(outputPath, plain);
  console.log(`Wrote ${plain.byteLength} bytes to ${outputPath} (pg_dump custom format).`);
  console.log(`Restore with: pg_restore --dbname=<connection string> ${outputPath}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
