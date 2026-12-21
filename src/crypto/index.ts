import { z } from "zod";
import { SintryError } from "../contracts";

/**
 * Envelope encryption with AES-256-GCM via Web Crypto only, so the same code
 * runs on Cloudflare Workers and Bun. No Node `Buffer` anywhere in this module.
 *
 * Formats (all segments are base64url without padding; standard base64 input
 * is also accepted when decoding keys):
 *
 * - Wrapped data key:  `v1.<base64url(iv[12] || aesGcm(masterKey, dataKey))>`
 *   AAD is the ASCII string "sintry-wrap-v1".
 * - Encrypted string:  `v1.<base64url(wrappedKeyRaw)>.<base64url(iv[12])>.<base64url(ciphertext)>`
 *   where wrappedKeyRaw is `iv[12] || aesGcm(masterKey, perRecordDataKey)` and
 *   ciphertext is aesGcm(perRecordDataKey, utf8(plaintext)) with AAD
 *   "sintry-string-v1". Every record gets a fresh random data key, so the
 *   master key never encrypts plaintext directly and can be rotated by
 *   re-wrapping data keys.
 * - Encrypted stream: a 16-byte header `SINTRY01 || noncePrefix[8]`, then
 *   frames of `uint32BE(ciphertextLength) || flags[1] || ciphertext`.
 *   Plaintext is split into 1 MiB chunks; each chunk's IV is
 *   `noncePrefix || uint32BE(chunkIndex)` and its AAD is
 *   `header || uint32BE(chunkIndex) || flags`, which binds every chunk to its
 *   position. flags bit 0 marks the final chunk (always emitted, possibly
 *   empty), so a truncated, reordered or extended stream fails to decrypt
 *   instead of silently yielding a prefix of the backup.
 *
 * Any authentication failure, malformed input or wrong key throws SintryError;
 * these functions never return unauthenticated plaintext. Error messages never
 * contain key material or plaintext.
 */

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
export const STREAM_CHUNK_BYTES = 1024 * 1024;
const STREAM_MAGIC = new TextEncoder().encode("SINTRY01");
const STREAM_HEADER_BYTES = 16; // magic[8] || noncePrefix[8]
const FRAME_HEADER_BYTES = 5; // uint32BE length || flags
const WRAP_AAD = new TextEncoder().encode("sintry-wrap-v1");
const STRING_AAD = new TextEncoder().encode("sintry-string-v1");

const masterKeySchema = z.string().min(1);
const ciphertextSchema = z.string().min(1).max(16 * 1024 * 1024);

function cryptoError(message: string): SintryError {
  return new SintryError("crypto_error", message, 500);
}

// ---------------------------------------------------------------------------
// base64 helpers (Workers-safe: btoa/atob, chunked to avoid stack overflow)
// ---------------------------------------------------------------------------

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decode standard base64 or base64url (padding optional). Throws SintryError on garbage. */
export function base64ToBytes(value: string): Uint8Array {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(value)) {
    throw cryptoError("Invalid base64 value.");
  }
  const standard = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw cryptoError("Invalid base64 value.");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// ---------------------------------------------------------------------------
// Key handling
// ---------------------------------------------------------------------------

function parseMasterKey(masterKeyB64: string): Uint8Array {
  const parsed = masterKeySchema.safeParse(masterKeyB64);
  if (!parsed.success) throw cryptoError("Master key is missing or invalid.");
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(parsed.data.trim());
  } catch {
    throw cryptoError("Master key is missing or invalid.");
  }
  if (bytes.length !== KEY_BYTES) {
    throw cryptoError("Master key must be base64 for 32 bytes.");
  }
  return bytes;
}

function assertDataKey(dataKey: Uint8Array): Uint8Array {
  if (!(dataKey instanceof Uint8Array) || dataKey.length !== KEY_BYTES) {
    throw cryptoError("Data key must be 32 bytes.");
  }
  // Copy so later caller mutation cannot change a key mid-operation.
  return new Uint8Array(dataKey);
}

async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new Uint8Array(raw), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export function generateDataKey(): Uint8Array {
  const key = new Uint8Array(KEY_BYTES);
  crypto.getRandomValues(key);
  return key;
}

async function aesEncrypt(
  key: CryptoKey,
  iv: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  const out = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: new Uint8Array(iv), additionalData: new Uint8Array(aad), tagLength: 128 },
    key,
    new Uint8Array(plaintext),
  );
  return new Uint8Array(out);
}

async function aesDecrypt(
  key: CryptoKey,
  iv: Uint8Array,
  ciphertext: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  try {
    const out = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: new Uint8Array(iv), additionalData: new Uint8Array(aad), tagLength: 128 },
      key,
      new Uint8Array(ciphertext),
    );
    return new Uint8Array(out);
  } catch {
    // Wrong key and tampered ciphertext are indistinguishable by design.
    throw cryptoError("Decryption failed: data is corrupt or the key is wrong.");
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Data-key wrapping
// ---------------------------------------------------------------------------

async function wrapRaw(masterKeyB64: string, dataKey: Uint8Array): Promise<Uint8Array> {
  const master = await importAesKey(parseMasterKey(masterKeyB64));
  const iv = new Uint8Array(IV_BYTES);
  crypto.getRandomValues(iv);
  const wrapped = await aesEncrypt(master, iv, assertDataKey(dataKey), WRAP_AAD);
  return concat([iv, wrapped]);
}

async function unwrapRaw(masterKeyB64: string, raw: Uint8Array): Promise<Uint8Array> {
  if (raw.length !== IV_BYTES + KEY_BYTES + TAG_BYTES) {
    throw cryptoError("Wrapped data key is malformed.");
  }
  const master = await importAesKey(parseMasterKey(masterKeyB64));
  const dataKey = await aesDecrypt(
    master,
    raw.subarray(0, IV_BYTES),
    raw.subarray(IV_BYTES),
    WRAP_AAD,
  );
  if (dataKey.length !== KEY_BYTES) throw cryptoError("Wrapped data key is malformed.");
  return dataKey;
}

/** Wrap a 32-byte data key under the master key. Returns `v1.<base64url>`. */
export async function wrapDataKey(masterKeyB64: string, dataKey: Uint8Array): Promise<string> {
  return `v1.${bytesToBase64Url(await wrapRaw(masterKeyB64, dataKey))}`;
}

export async function unwrapDataKey(masterKeyB64: string, wrapped: string): Promise<Uint8Array> {
  const parsed = ciphertextSchema.safeParse(wrapped);
  if (!parsed.success) throw cryptoError("Wrapped data key is malformed.");
  const parts = parsed.data.split(".");
  if (parts.length !== 2 || parts[0] !== "v1" || !parts[1]) {
    throw cryptoError("Wrapped data key is malformed or has an unsupported version.");
  }
  return unwrapRaw(masterKeyB64, base64ToBytes(parts[1]));
}

// ---------------------------------------------------------------------------
// String envelope encryption (credentials at rest)
// ---------------------------------------------------------------------------

export async function encryptString(masterKeyB64: string, plaintext: string): Promise<string> {
  if (typeof plaintext !== "string") throw cryptoError("Plaintext must be a string.");
  const dataKey = generateDataKey();
  const wrappedRaw = await wrapRaw(masterKeyB64, dataKey);
  const iv = new Uint8Array(IV_BYTES);
  crypto.getRandomValues(iv);
  const key = await importAesKey(dataKey);
  const ciphertext = await aesEncrypt(key, iv, new TextEncoder().encode(plaintext), STRING_AAD);
  return [
    "v1",
    bytesToBase64Url(wrappedRaw),
    bytesToBase64Url(iv),
    bytesToBase64Url(ciphertext),
  ].join(".");
}

export async function decryptString(masterKeyB64: string, ciphertext: string): Promise<string> {
  const parsed = ciphertextSchema.safeParse(ciphertext);
  if (!parsed.success) throw cryptoError("Ciphertext is malformed.");
  const parts = parsed.data.split(".");
  if (parts.length !== 4 || parts[0] !== "v1" || !parts[1] || !parts[2] || !parts[3]) {
    throw cryptoError("Ciphertext is malformed or has an unsupported version.");
  }
  const dataKey = await unwrapRaw(masterKeyB64, base64ToBytes(parts[1]));
  const iv = base64ToBytes(parts[2]);
  if (iv.length !== IV_BYTES) throw cryptoError("Ciphertext is malformed.");
  const body = base64ToBytes(parts[3]);
  if (body.length < TAG_BYTES) throw cryptoError("Ciphertext is malformed.");
  const key = await importAesKey(dataKey);
  const plaintext = await aesDecrypt(key, iv, body, STRING_AAD);
  return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
}

// ---------------------------------------------------------------------------
// Streaming file encryption (backups)
// ---------------------------------------------------------------------------

function uint32be(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

function chunkIv(header: Uint8Array, index: number): Uint8Array {
  return concat([header.subarray(8, 16), uint32be(index)]);
}

function chunkAad(header: Uint8Array, index: number, flags: number): Uint8Array {
  return concat([header, uint32be(index), new Uint8Array([flags])]);
}

export function createEncryptStream(dataKey: Uint8Array): TransformStream<Uint8Array, Uint8Array> {
  const keyBytes = assertDataKey(dataKey);
  const header = new Uint8Array(STREAM_HEADER_BYTES);
  header.set(STREAM_MAGIC, 0);
  crypto.getRandomValues(header.subarray(8, 16));

  let keyPromise: Promise<CryptoKey> | undefined;
  let buffered: Uint8Array = new Uint8Array(0);
  let index = 0;
  let headerSent = false;

  const getKey = (): Promise<CryptoKey> => (keyPromise ??= importAesKey(keyBytes));

  async function emitChunk(
    controller: TransformStreamDefaultController<Uint8Array>,
    plaintext: Uint8Array,
    final: boolean,
  ): Promise<void> {
    if (index > 0xffffffff) throw cryptoError("Backup stream is too large to encrypt.");
    if (!headerSent) {
      controller.enqueue(new Uint8Array(header));
      headerSent = true;
    }
    const flags = final ? 1 : 0;
    const ciphertext = await aesEncrypt(
      await getKey(),
      chunkIv(header, index),
      plaintext,
      chunkAad(header, index, flags),
    );
    index++;
    const frameHeader = new Uint8Array(FRAME_HEADER_BYTES);
    new DataView(frameHeader.buffer).setUint32(0, ciphertext.length, false);
    frameHeader[4] = flags;
    controller.enqueue(concat([frameHeader, ciphertext]));
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      if (!(chunk instanceof Uint8Array)) throw cryptoError("Encrypt stream expects bytes.");
      buffered = buffered.length === 0 ? new Uint8Array(chunk) : concat([buffered, chunk]);
      while (buffered.length >= STREAM_CHUNK_BYTES) {
        const piece = buffered.subarray(0, STREAM_CHUNK_BYTES);
        buffered = buffered.slice(STREAM_CHUNK_BYTES);
        await emitChunk(controller, piece, false);
      }
    },
    async flush(controller) {
      // Always emit a final frame (possibly empty) so truncation is detectable.
      await emitChunk(controller, buffered, true);
      buffered = new Uint8Array(0);
    },
  });
}

export function createDecryptStream(dataKey: Uint8Array): TransformStream<Uint8Array, Uint8Array> {
  const keyBytes = assertDataKey(dataKey);
  let keyPromise: Promise<CryptoKey> | undefined;
  let buffered: Uint8Array = new Uint8Array(0);
  let header: Uint8Array | undefined;
  let index = 0;
  let sawFinal = false;

  const getKey = (): Promise<CryptoKey> => (keyPromise ??= importAesKey(keyBytes));

  async function drain(controller: TransformStreamDefaultController<Uint8Array>): Promise<void> {
    if (sawFinal) {
      if (buffered.length > 0) throw cryptoError("Encrypted stream has trailing data.");
      return;
    }
    if (!header) {
      if (buffered.length < STREAM_HEADER_BYTES) return;
      header = buffered.slice(0, STREAM_HEADER_BYTES);
      buffered = buffered.slice(STREAM_HEADER_BYTES);
      for (let i = 0; i < STREAM_MAGIC.length; i++) {
        if (header[i] !== STREAM_MAGIC[i]) {
          throw cryptoError("Encrypted stream has an unsupported format.");
        }
      }
    }
    while (!sawFinal && buffered.length >= FRAME_HEADER_BYTES) {
      const length = new DataView(
        buffered.buffer,
        buffered.byteOffset,
        FRAME_HEADER_BYTES,
      ).getUint32(0, false);
      const flags = buffered[4] ?? 0;
      if (flags !== 0 && flags !== 1) throw cryptoError("Encrypted stream is corrupt.");
      const final = flags === 1;
      if (length < TAG_BYTES || length > STREAM_CHUNK_BYTES + TAG_BYTES) {
        throw cryptoError("Encrypted stream is corrupt.");
      }
      if (!final && length !== STREAM_CHUNK_BYTES + TAG_BYTES) {
        throw cryptoError("Encrypted stream is corrupt.");
      }
      if (buffered.length < FRAME_HEADER_BYTES + length) return; // wait for more
      const ciphertext = buffered.slice(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + length);
      buffered = buffered.slice(FRAME_HEADER_BYTES + length);
      if (index > 0xffffffff) throw cryptoError("Encrypted stream is too large.");
      const plaintext = await aesDecrypt(
        await getKey(),
        chunkIv(header, index),
        ciphertext,
        chunkAad(header, index, flags),
      );
      index++;
      if (final) sawFinal = true;
      if (plaintext.length > 0) controller.enqueue(plaintext);
    }
    if (sawFinal && buffered.length > 0) {
      throw cryptoError("Encrypted stream has trailing data.");
    }
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      if (!(chunk instanceof Uint8Array)) throw cryptoError("Decrypt stream expects bytes.");
      if (sawFinal && chunk.length > 0) throw cryptoError("Encrypted stream has trailing data.");
      buffered = buffered.length === 0 ? new Uint8Array(chunk) : concat([buffered, chunk]);
      await drain(controller);
    },
    async flush(controller) {
      await drain(controller);
      if (!header || !sawFinal || buffered.length > 0) {
        throw cryptoError("Encrypted stream is truncated.");
      }
    },
  });
}
