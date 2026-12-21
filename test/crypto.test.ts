import { describe, expect, test } from "bun:test";
import {
  base64ToBytes,
  bytesToBase64,
  createDecryptStream,
  createEncryptStream,
  decryptString,
  encryptString,
  generateDataKey,
  unwrapDataKey,
  wrapDataKey,
  STREAM_CHUNK_BYTES,
} from "../src/crypto/index";
import { SintryError } from "../src/contracts";

function randomMasterKeyB64(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64(bytes);
}

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Deterministic pseudo-random bytes so failures reproduce. */
function patternBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = 0x12345678;
  for (let i = 0; i < length; i++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    out[i] = (state >>> 24) & 0xff;
  }
  return out;
}

function splitEvery(bytes: Uint8Array, size: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.slice(i, i + size));
  return chunks;
}

describe("encryptString / decryptString", () => {
  test("round-trips a connection string", async () => {
    const master = randomMasterKeyB64();
    const plaintext = "postgresql://user:secret@host.example/db?sslmode=require";
    const ciphertext = await encryptString(master, plaintext);
    expect(ciphertext.startsWith("v1.")).toBe(true);
    expect(ciphertext).not.toContain("secret");
    expect(await decryptString(master, ciphertext)).toBe(plaintext);
  });

  test("round-trips empty, unicode and long strings", async () => {
    const master = randomMasterKeyB64();
    for (const plaintext of ["", "é👍🏽 ünïcode", "x".repeat(100_000)]) {
      const ciphertext = await encryptString(master, plaintext);
      expect(await decryptString(master, ciphertext)).toBe(plaintext);
    }
  });

  test("each encryption uses a fresh data key (ciphertexts differ)", async () => {
    const master = randomMasterKeyB64();
    const a = await encryptString(master, "same plaintext");
    const b = await encryptString(master, "same plaintext");
    expect(a).not.toBe(b);
    expect(await decryptString(master, a)).toBe("same plaintext");
    expect(await decryptString(master, b)).toBe("same plaintext");
  });

  test("wrong master key throws SintryError, never returns garbage", async () => {
    const ciphertext = await encryptString(randomMasterKeyB64(), "sensitive");
    const attempt = decryptString(randomMasterKeyB64(), ciphertext);
    await expect(attempt).rejects.toBeInstanceOf(SintryError);
  });

  test("tampered ciphertext throws", async () => {
    const master = randomMasterKeyB64();
    const ciphertext = await encryptString(master, "sensitive value");
    const parts = ciphertext.split(".");
    // Flip a character in the ciphertext segment (keeping valid base64url).
    const body = parts[3] ?? "";
    parts[3] = (body.startsWith("A") ? "B" : "A") + body.slice(1);
    await expect(decryptString(master, parts.join("."))).rejects.toBeInstanceOf(SintryError);
  });

  test("tampered wrapped key throws", async () => {
    const master = randomMasterKeyB64();
    const ciphertext = await encryptString(master, "sensitive value");
    const parts = ciphertext.split(".");
    const wrapped = parts[1] ?? "";
    parts[1] = wrapped.slice(0, -2) + (wrapped.endsWith("AA") ? "BB" : "AA");
    await expect(decryptString(master, parts.join("."))).rejects.toBeInstanceOf(SintryError);
  });

  test("malformed ciphertext and bad master key throw SintryError", async () => {
    const master = randomMasterKeyB64();
    await expect(decryptString(master, "not-a-ciphertext")).rejects.toBeInstanceOf(SintryError);
    await expect(decryptString(master, "v2.aaa.bbb.ccc")).rejects.toBeInstanceOf(SintryError);
    await expect(decryptString(master, "")).rejects.toBeInstanceOf(SintryError);
    await expect(encryptString("!!!not-base64!!!", "x")).rejects.toBeInstanceOf(SintryError);
    // 16-byte key is not a valid master key.
    await expect(encryptString(bytesToBase64(new Uint8Array(16)), "x")).rejects.toBeInstanceOf(
      SintryError,
    );
  });
});

describe("wrapDataKey / unwrapDataKey", () => {
  test("round-trips a generated data key", async () => {
    const master = randomMasterKeyB64();
    const dataKey = generateDataKey();
    expect(dataKey.length).toBe(32);
    const wrapped = await wrapDataKey(master, dataKey);
    expect(wrapped.startsWith("v1.")).toBe(true);
    expect(await unwrapDataKey(master, wrapped)).toEqual(dataKey);
  });

  test("wrong master key cannot unwrap", async () => {
    const wrapped = await wrapDataKey(randomMasterKeyB64(), generateDataKey());
    await expect(unwrapDataKey(randomMasterKeyB64(), wrapped)).rejects.toBeInstanceOf(
      SintryError,
    );
  });

  test("rejects wrong-size data keys", async () => {
    await expect(wrapDataKey(randomMasterKeyB64(), new Uint8Array(16))).rejects.toBeInstanceOf(
      SintryError,
    );
    expect(() => createEncryptStream(new Uint8Array(16))).toThrow(SintryError);
    expect(() => createDecryptStream(new Uint8Array(0))).toThrow(SintryError);
  });
});

describe("base64 helpers", () => {
  test("round-trip all byte values and accept base64url", () => {
    const bytes = new Uint8Array(256).map((_, i) => i);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
    expect(base64ToBytes("-_8")).toEqual(new Uint8Array([0xfb, 0xff]));
    expect(() => base64ToBytes("not base64!")).toThrow(SintryError);
  });
});

describe("streaming encryption", () => {
  async function roundTrip(plaintext: Uint8Array, feedSize: number): Promise<Uint8Array> {
    const dataKey = generateDataKey();
    const encrypted = await collect(
      streamOf(splitEvery(plaintext, feedSize)).pipeThrough(createEncryptStream(dataKey)),
    );
    return collect(streamOf(splitEvery(encrypted, 7777)).pipeThrough(createDecryptStream(dataKey)));
  }

  test("round-trips 0 bytes", async () => {
    expect(await roundTrip(new Uint8Array(0), 10)).toEqual(new Uint8Array(0));
  });

  test("round-trips a small payload fed byte by byte", async () => {
    const plaintext = new TextEncoder().encode("hello sintry");
    expect(await roundTrip(plaintext, 1)).toEqual(plaintext);
  });

  test("round-trips across chunk boundaries (>2 chunks)", async () => {
    const plaintext = patternBytes(STREAM_CHUNK_BYTES * 2 + 12_345);
    const out = await roundTrip(plaintext, 65_536);
    expect(out.length).toBe(plaintext.length);
    expect(await sha256Hex(out)).toBe(await sha256Hex(plaintext));
  });

  test("round-trips exactly one chunk", async () => {
    const plaintext = patternBytes(STREAM_CHUNK_BYTES);
    const out = await roundTrip(plaintext, STREAM_CHUNK_BYTES);
    expect(await sha256Hex(out)).toBe(await sha256Hex(plaintext));
  });

  test("ciphertext does not contain the plaintext", async () => {
    const dataKey = generateDataKey();
    const plaintext = new TextEncoder().encode("TOP-SECRET-DUMP-CONTENTS".repeat(100));
    const encrypted = await collect(
      streamOf([plaintext]).pipeThrough(createEncryptStream(dataKey)),
    );
    expect(new TextDecoder().decode(encrypted)).not.toContain("TOP-SECRET");
  });

  async function encryptedSample(): Promise<{ dataKey: Uint8Array; encrypted: Uint8Array }> {
    const dataKey = generateDataKey();
    const plaintext = patternBytes(STREAM_CHUNK_BYTES + 500);
    const encrypted = await collect(
      streamOf(splitEvery(plaintext, 100_000)).pipeThrough(createEncryptStream(dataKey)),
    );
    return { dataKey, encrypted };
  }

  test("truncated stream (final frame missing) fails", async () => {
    const { dataKey, encrypted } = await encryptedSample();
    // Drop the last 100 bytes: the final frame is incomplete.
    const truncated = encrypted.slice(0, encrypted.length - 100);
    await expect(
      collect(streamOf([truncated]).pipeThrough(createDecryptStream(dataKey))),
    ).rejects.toBeInstanceOf(SintryError);
  });

  test("stream cut exactly at a frame boundary still fails (no final chunk)", async () => {
    const { dataKey, encrypted } = await encryptedSample();
    // Header (16) + first frame header (5) + one full chunk + tag.
    const cut = encrypted.slice(0, 16 + 5 + STREAM_CHUNK_BYTES + 16);
    await expect(
      collect(streamOf([cut]).pipeThrough(createDecryptStream(dataKey))),
    ).rejects.toBeInstanceOf(SintryError);
  });

  test("tampered chunk fails", async () => {
    const { dataKey, encrypted } = await encryptedSample();
    const tampered = new Uint8Array(encrypted);
    tampered[1000] = (tampered[1000] ?? 0) ^ 0xff;
    await expect(
      collect(streamOf([tampered]).pipeThrough(createDecryptStream(dataKey))),
    ).rejects.toBeInstanceOf(SintryError);
  });

  test("tampered final chunk fails", async () => {
    const { dataKey, encrypted } = await encryptedSample();
    const tampered = new Uint8Array(encrypted);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0x01;
    await expect(
      collect(streamOf([tampered]).pipeThrough(createDecryptStream(dataKey))),
    ).rejects.toBeInstanceOf(SintryError);
  });

  test("wrong data key fails", async () => {
    const { encrypted } = await encryptedSample();
    await expect(
      collect(streamOf([encrypted]).pipeThrough(createDecryptStream(generateDataKey()))),
    ).rejects.toBeInstanceOf(SintryError);
  });

  test("trailing data after the final chunk fails", async () => {
    const dataKey = generateDataKey();
    const encrypted = await collect(
      streamOf([new TextEncoder().encode("data")]).pipeThrough(createEncryptStream(dataKey)),
    );
    const extended = new Uint8Array(encrypted.length + 1);
    extended.set(encrypted, 0);
    extended[encrypted.length] = 0x00;
    await expect(
      collect(streamOf([extended]).pipeThrough(createDecryptStream(dataKey))),
    ).rejects.toBeInstanceOf(SintryError);
  });

  test("empty / garbage input fails instead of yielding empty plaintext", async () => {
    const dataKey = generateDataKey();
    await expect(
      collect(streamOf([]).pipeThrough(createDecryptStream(dataKey))),
    ).rejects.toBeInstanceOf(SintryError);
    await expect(
      collect(
        streamOf([new TextEncoder().encode("this is not an encrypted stream at all")]).pipeThrough(
          createDecryptStream(dataKey),
        ),
      ),
    ).rejects.toBeInstanceOf(SintryError);
  });
});
