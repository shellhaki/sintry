import { manifestSchema, SintryError, type Manifest } from "./contracts.ts";
import { createDecryptStream, unwrapDataKey } from "./crypto/index.ts";

/**
 * Exit path: decrypt a downloaded backup object with only the manifest
 * (from GET /v1/backups/:id/manifest or the .manifest.json sidecar in the
 * bucket) and the master key. No Sintry service needed:
 *
 *   SINTRY_MASTER_KEY=... bun run scripts/decrypt-backup.ts \
 *     --manifest backup.manifest.json --input backup.dump.gz.enc \
 *     --output backup.dump
 *   pg_restore --dbname=... backup.dump
 */
export async function decryptBackupBytes(
  manifestInput: unknown,
  encrypted: Uint8Array,
  masterKey: string,
): Promise<Uint8Array> {
  const parsed = manifestSchema.safeParse(manifestInput);
  if (!parsed.success) {
    throw new SintryError(
      "manifest_invalid",
      "That manifest file is not a Sintry backup manifest (missing wrappedDataKey or checksum fields).",
      400,
    );
  }
  const manifest: Manifest = parsed.data;
  if (encrypted.byteLength !== manifest.sizeBytes) {
    throw new SintryError(
      "backup_corrupt",
      `Backup file is ${encrypted.byteLength} bytes but the manifest says ${manifest.sizeBytes}. Re-download the object named ${manifest.objectKey}.`,
      400,
    );
  }
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(encrypted));
  const sha256 = [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  if (sha256 !== manifest.sha256) {
    throw new SintryError(
      "backup_corrupt",
      "Backup file checksum does not match the manifest. Re-download it; do not restore a corrupted copy.",
      400,
    );
  }
  const dataKey = await unwrapDataKey(masterKey, manifest.wrappedDataKey);
  const stream = new Blob([new Uint8Array(encrypted)])
    .stream()
    .pipeThrough(createDecryptStream(dataKey))
    .pipeThrough(
      new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>,
    );
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
