import {
  SintryError,
  manifestSchema,
  type Manifest,
} from "../contracts.ts";
import { createDecryptStream, unwrapDataKey } from "../crypto/index.ts";
import {
  countingTransform,
  gunzipStream,
  hashStream,
  loadStorageTarget,
  type BackupRow,
  type StorageLike,
  type WorkerDeps,
} from "./shared.ts";

/** Parses and validates the manifest stored on a backup row. */
export function manifestOf(backup: BackupRow): Manifest {
  if (backup.manifest === null || backup.manifest === undefined) {
    throw new SintryError(
      "manifest_missing",
      `Backup ${backup.id} has no manifest; it cannot be verified or restored.`,
      409,
    );
  }
  const raw =
    typeof backup.manifest === "string" ? JSON.parse(backup.manifest) : backup.manifest;
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SintryError(
      "manifest_invalid",
      `Backup ${backup.id} has an invalid manifest; it cannot be verified or restored.`,
      409,
    );
  }
  return parsed.data;
}

export async function storageForBackup(
  deps: WorkerDeps,
  backup: BackupRow,
): Promise<StorageLike> {
  const target = await loadStorageTarget(deps.db, backup.storage_target_id);
  return deps.storageFor(target);
}

export interface DecryptedDownload {
  /** Plaintext pg_dump custom-format bytes. */
  stream: ReadableStream<Uint8Array>;
  /** Ciphertext size/SHA-256, valid once `stream` is fully consumed. */
  ciphertext(): { sizeBytes: number; sha256: string };
}

/**
 * Downloads a backup object and returns the decrypted, gunzipped dump stream.
 * The ciphertext is counted and hashed on the way through so callers can
 * check it against the manifest (a stored object that does not match its
 * manifest SHA-256 is treated as failed, per docs/spec/security.md).
 */
export async function downloadDecrypted(
  deps: WorkerDeps,
  storage: StorageLike,
  manifest: Manifest,
): Promise<DecryptedDownload> {
  const dataKey = await unwrapDataKey(deps.env.SINTRY_MASTER_KEY, manifest.wrappedDataKey);
  const objectStream = await storage.getObject(manifest.objectKey);
  const counter = countingTransform();
  const stream = objectStream
    .pipeThrough(counter.stream)
    .pipeThrough(createDecryptStream(dataKey))
    .pipeThrough(gunzipStream());
  return { stream, ciphertext: () => counter.result() };
}

/**
 * Integrity pre-check for restore: hash the stored object and compare with
 * the manifest BEFORE writing anything into the customer's target database.
 * Costs a second download in runRestoreJob; correctness beats bandwidth here.
 */
export async function verifyObjectIntegrity(
  storage: StorageLike,
  manifest: Manifest,
): Promise<void> {
  const { sizeBytes, sha256 } = await hashStream(await storage.getObject(manifest.objectKey));
  if (sha256 !== manifest.sha256 || sizeBytes !== manifest.sizeBytes) {
    throw new SintryError(
      "backup_corrupt",
      `Stored backup object does not match its manifest ` +
        `(expected ${manifest.sizeBytes} bytes sha256 ${manifest.sha256}, ` +
        `got ${sizeBytes} bytes sha256 ${sha256}). Refusing to restore it.`,
      409,
    );
  }
}
