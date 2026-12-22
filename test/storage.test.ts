import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { S3Storage } from "../src/storage/index";
import { SintryError } from "../src/contracts";

const ACCESS_KEY = "test-access-key";
const SECRET_KEY = "test-secret-key-do-not-leak";
const BUCKET = "backups";

interface RecordedRequest {
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  headers: Headers;
  body: Uint8Array;
}

interface MultipartState {
  key: string;
  parts: Map<number, Uint8Array>;
}

let server: ReturnType<typeof Bun.serve>;
let endpoint: string;
let objects: Map<string, { body: Uint8Array; etag: string; contentType: string }>;
let uploads: Map<string, MultipartState>;
let requests: RecordedRequest[];
let failPartNumber: number | undefined;
let uploadCounter: number;

function xml(body: string, status = 200): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
    status,
    headers: { "content-type": "application/xml" },
  });
}

function s3Error(code: string, status: number): Response {
  return xml(`<Error><Code>${code}</Code><Message>${code}</Message></Error>`, status);
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = new Uint8Array(await req.arrayBuffer());
      requests.push({
        method: req.method,
        pathname: url.pathname,
        searchParams: url.searchParams,
        headers: req.headers,
        body,
      });

      const prefix = `/${BUCKET}/`;
      if (!url.pathname.startsWith(prefix)) return s3Error("NoSuchBucket", 404);
      const key = url.pathname
        .slice(prefix.length)
        .split("/")
        .map((segment) => decodeURIComponent(segment))
        .join("/");

      // Multipart initiate: POST ?uploads=
      if (req.method === "POST" && url.searchParams.has("uploads")) {
        const uploadId = `upload-${++uploadCounter}`;
        uploads.set(uploadId, { key, parts: new Map() });
        return xml(
          `<InitiateMultipartUploadResult><Bucket>${BUCKET}</Bucket>` +
            `<Key>${key}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        );
      }
      // Upload part: PUT ?partNumber=&uploadId=
      if (req.method === "PUT" && url.searchParams.has("partNumber")) {
        const partNumber = Number(url.searchParams.get("partNumber"));
        const upload = uploads.get(url.searchParams.get("uploadId") ?? "");
        if (!upload) return s3Error("NoSuchUpload", 404);
        if (failPartNumber === partNumber) return s3Error("InternalError", 500);
        upload.parts.set(partNumber, body);
        return new Response(null, { headers: { etag: `"part-${partNumber}"` } });
      }
      // Complete: POST ?uploadId=
      if (req.method === "POST" && url.searchParams.has("uploadId")) {
        const uploadId = url.searchParams.get("uploadId") ?? "";
        const upload = uploads.get(uploadId);
        if (!upload) return s3Error("NoSuchUpload", 404);
        const partNumbers = [...new TextDecoder().decode(body).matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map(
          (m) => Number(m[1]),
        );
        const chunks = partNumbers.map((n) => upload.parts.get(n) ?? new Uint8Array(0));
        const assembled = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
        let offset = 0;
        for (const chunk of chunks) {
          assembled.set(chunk, offset);
          offset += chunk.length;
        }
        objects.set(upload.key, {
          body: assembled,
          etag: '"multipart-etag"',
          contentType: "application/octet-stream",
        });
        uploads.delete(uploadId);
        return xml(
          `<CompleteMultipartUploadResult><Bucket>${BUCKET}</Bucket><Key>${upload.key}</Key>` +
            `<ETag>&quot;multipart-etag&quot;</ETag></CompleteMultipartUploadResult>`,
        );
      }
      // Abort: DELETE ?uploadId=
      if (req.method === "DELETE" && url.searchParams.has("uploadId")) {
        uploads.delete(url.searchParams.get("uploadId") ?? "");
        return new Response(null, { status: 204 });
      }

      switch (req.method) {
        case "PUT": {
          const etag = `"etag-${body.length}"`;
          objects.set(key, {
            body,
            etag,
            contentType: req.headers.get("content-type") ?? "",
          });
          return new Response(null, { headers: { etag } });
        }
        case "GET": {
          const object = objects.get(key);
          if (!object) return s3Error("NoSuchKey", 404);
          return new Response(new Uint8Array(object.body), {
            headers: { etag: object.etag, "content-type": object.contentType },
          });
        }
        case "HEAD": {
          const object = objects.get(key);
          if (!object) return new Response(null, { status: 404 });
          return new Response(null, {
            headers: { etag: object.etag, "content-length": String(object.body.length) },
          });
        }
        case "DELETE": {
          objects.delete(key);
          return new Response(null, { status: 204 });
        }
        default:
          return s3Error("MethodNotAllowed", 405);
      }
    },
  });
  endpoint = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

beforeEach(() => {
  objects = new Map();
  uploads = new Map();
  requests = [];
  failPartNumber = undefined;
  uploadCounter = 0;
});

function makeStorage(partSizeBytes?: number): S3Storage {
  return new S3Storage({
    endpoint,
    bucket: BUCKET,
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET_KEY,
    ...(partSizeBytes === undefined ? {} : { partSizeBytes }),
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

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

/**
 * Independently recompute the SigV4 signature for a recorded request
 * (node:crypto here, Web Crypto in the implementation) and compare.
 */
function verifySignature(recorded: RecordedRequest): void {
  const authorization = recorded.headers.get("authorization") ?? "";
  const match =
    /^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
      authorization,
    );
  expect(match).not.toBeNull();
  const credential = match?.[1] ?? "";
  const signedHeaders = (match?.[2] ?? "").split(";");
  const signature = match?.[3] ?? "";
  const [accessKey, dateStamp, region, service, terminator] = credential.split("/");
  expect(accessKey).toBe(ACCESS_KEY);
  expect(region).toBe("us-east-1");
  expect(service).toBe("s3");
  expect(terminator).toBe("aws4_request");

  const canonicalHeaders = signedHeaders
    .map((name) => `${name}:${recorded.headers.get(name) ?? ""}\n`)
    .join("");
  const query = [...recorded.searchParams.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join("&");
  const payloadHash = recorded.headers.get("x-amz-content-sha256") ?? "";
  const canonicalRequest = [
    recorded.method,
    recorded.pathname,
    query,
    canonicalHeaders,
    signedHeaders.join(";"),
    payloadHash,
  ].join("\n");
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    recorded.headers.get("x-amz-date") ?? "",
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  let key: Buffer = createHmac("sha256", `AWS4${SECRET_KEY}`).update(dateStamp ?? "").digest();
  key = createHmac("sha256", key).update(region ?? "").digest();
  key = createHmac("sha256", key).update("s3").digest();
  key = createHmac("sha256", key).update("aws4_request").digest();
  const expected = createHmac("sha256", key).update(stringToSign).digest("hex");
  expect(signature).toBe(expected);
}

describe("S3Storage small objects", () => {
  test("put/get/head/delete round-trip with a valid SigV4 signature", async () => {
    const storage = makeStorage();
    const body = new TextEncoder().encode("backup-bytes");
    const put = await storage.putObject("db1/backup-1.dump", body, "application/octet-stream");
    expect(put.etag).toBe(`"etag-${body.length}"`);

    const putRequest = requests.find((r) => r.method === "PUT");
    expect(putRequest?.pathname).toBe(`/${BUCKET}/db1/backup-1.dump`);
    // Signed payload hash, not UNSIGNED-PAYLOAD, for in-memory puts.
    expect(putRequest?.headers.get("x-amz-content-sha256")).toBe(
      createHash("sha256").update(body).digest("hex"),
    );
    if (putRequest) verifySignature(putRequest);

    const downloaded = await collect(await storage.getObject("db1/backup-1.dump"));
    expect(downloaded).toEqual(body);

    expect(await storage.headObject("db1/backup-1.dump")).toEqual({
      sizeBytes: body.length,
      etag: `"etag-${body.length}"`,
    });

    await storage.deleteObject("db1/backup-1.dump");
    expect(await storage.headObject("db1/backup-1.dump")).toBeNull();
    expect(objects.size).toBe(0);
  });

  test("head of a missing object is null; get of a missing object throws SintryError", async () => {
    const storage = makeStorage();
    expect(await storage.headObject("nope.dump")).toBeNull();
    await expect(storage.getObject("nope.dump")).rejects.toBeInstanceOf(SintryError);
  });

  test("keys with spaces and unicode are encoded path-style", async () => {
    const storage = makeStorage();
    const body = new TextEncoder().encode("x");
    await storage.putObject("my db/ü backup.dump", body);
    expect(requests[0]?.pathname).toBe(`/${BUCKET}/my%20db/%C3%BC%20backup.dump`);
    expect(await collect(await storage.getObject("my db/ü backup.dump"))).toEqual(body);
  });

  test("rejects keys that could escape the bucket", async () => {
    const storage = makeStorage();
    await expect(storage.putObject("../escape", new Uint8Array(1))).rejects.toBeInstanceOf(
      SintryError,
    );
    await expect(storage.putObject("/absolute", new Uint8Array(1))).rejects.toBeInstanceOf(
      SintryError,
    );
    await expect(storage.getObject("a//b")).rejects.toBeInstanceOf(SintryError);
    expect(requests.length).toBe(0);
  });

  test("invalid config throws without leaking the secret", () => {
    expect(
      () =>
        new S3Storage({
          endpoint: "not a url",
          bucket: BUCKET,
          accessKeyId: ACCESS_KEY,
          secretAccessKey: SECRET_KEY,
        }),
    ).toThrow(SintryError);
    try {
      new S3Storage({
        endpoint,
        bucket: "bad/bucket",
        accessKeyId: ACCESS_KEY,
        secretAccessKey: SECRET_KEY,
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SintryError);
      expect((error as Error).message).not.toContain(SECRET_KEY);
    }
  });

  test("normalizes single-slash scheme and duplicated R2 suffix in endpoint", async () => {
    const seen: string[] = [];
    const storage = new S3Storage(
      {
        endpoint:
          "https:/acct123.r2.cloudflarestorage.com.r2.cloudflarestorage.com",
        bucket: BUCKET,
        accessKeyId: ACCESS_KEY,
        secretAccessKey: SECRET_KEY,
      },
      (async (input: URL | RequestInfo) => {
        seen.push(String(input));
        return new Response(null, { status: 200 });
      }) as typeof fetch,
    );
    await storage.testWrite();
    expect(seen[0]).toStartWith(
      "https://acct123.r2.cloudflarestorage.com/backups/.sintry-probe/",
    );
  });

  test("default fetch keeps its binding (Workers throws otherwise)", async () => {
    const original = globalThis.fetch;
    // Simulate Cloudflare Workers: fetch throws when called with a
    // foreign `this` (e.g. stored on a class and called as a method).
    globalThis.fetch = function (this: unknown, input: any, init?: any) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return original(input, init);
    } as typeof fetch;
    try {
      const storage = new S3Storage({
        endpoint, bucket: BUCKET, accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY,
      });
      await storage.testWrite();
    } finally {
      globalThis.fetch = original;
    }
  });

  test("injected global fetch keeps its binding (API passes fetchFn)", async () => {
    // Regression: the API does `const fetchFn = deps.fetchFn ?? fetch` and
    // passes it in, so the constructor default-wrap never applied and
    // this.fetchFn() threw Illegal invocation in Workers on the storage
    // page write test, while a direct S3Storage probe passed.
    const original = globalThis.fetch;
    const workersFetch = function (this: unknown, input: any, init?: any) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return original(input, init);
    } as typeof fetch;
    const storage = new S3Storage(
      { endpoint, bucket: BUCKET, accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
      workersFetch,
    );
    await storage.testWrite();
    expect(objects.size).toBe(0);
  });

  test("testWrite puts and deletes a probe, leaving nothing behind", async () => {
    const storage = makeStorage();
    await storage.testWrite();
    expect(objects.size).toBe(0);
    expect(requests.map((r) => r.method)).toEqual(["PUT", "DELETE"]);
    expect(requests[0]?.pathname).toContain("/.sintry-probe/");
  });
});

describe("S3Storage presignGet", () => {
  test("produces a well-formed presigned URL that downloads the object", async () => {
    const storage = makeStorage();
    const body = new TextEncoder().encode("presigned-content");
    await storage.putObject("db1/file.dump", body);

    const url = new URL(await storage.presignGet("db1/file.dump", 3600));
    expect(url.origin).toBe(endpoint);
    expect(url.pathname).toBe(`/${BUCKET}/db1/file.dump`);
    expect(url.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(url.searchParams.get("X-Amz-Credential")).toMatch(
      new RegExp(`^${ACCESS_KEY}/\\d{8}/us-east-1/s3/aws4_request$`),
    );
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(url.toString()).not.toContain(SECRET_KEY);

    // Recompute the presign signature independently.
    const credential = url.searchParams.get("X-Amz-Credential") ?? "";
    const dateStamp = credential.split("/")[1] ?? "";
    const queryParams = [...url.searchParams.entries()]
      .filter(([name]) => name !== "X-Amz-Signature")
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
      .join("&");
    const canonicalRequest = [
      "GET",
      url.pathname,
      queryParams,
      `host:${url.host}\n`,
      "host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      url.searchParams.get("X-Amz-Date") ?? "",
      `${dateStamp}/us-east-1/s3/aws4_request`,
      createHash("sha256").update(canonicalRequest).digest("hex"),
    ].join("\n");
    let key: Buffer = createHmac("sha256", `AWS4${SECRET_KEY}`).update(dateStamp).digest();
    key = createHmac("sha256", key).update("us-east-1").digest();
    key = createHmac("sha256", key).update("s3").digest();
    key = createHmac("sha256", key).update("aws4_request").digest();
    expect(url.searchParams.get("X-Amz-Signature")).toBe(
      createHmac("sha256", key).update(stringToSign).digest("hex"),
    );

    const response = await fetch(url.toString());
    expect(response.ok).toBe(true);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
  });

  test("rejects out-of-range expiry", async () => {
    const storage = makeStorage();
    await expect(storage.presignGet("k", 0)).rejects.toBeInstanceOf(SintryError);
    await expect(storage.presignGet("k", 604801)).rejects.toBeInstanceOf(SintryError);
    await expect(storage.presignGet("k", 1.5)).rejects.toBeInstanceOf(SintryError);
  });
});

describe("S3Storage multipart streaming upload", () => {
  test("streams via initiate/parts/complete with partSizeBytes parts", async () => {
    const storage = makeStorage(1024);
    const body = new Uint8Array(2500).map((_, i) => i % 251);
    // Feed in awkward chunk sizes that do not align with the part size.
    const chunks = [body.slice(0, 700), body.slice(700, 2000), body.slice(2000)];
    const result = await storage.putObject("db1/big.dump", streamOf(chunks));
    expect(result.etag).toBe('"multipart-etag"');

    const kinds = requests.map((r) => {
      if (r.method === "POST" && r.searchParams.has("uploads")) return "initiate";
      if (r.method === "PUT") return `part-${r.searchParams.get("partNumber")}:${r.body.length}`;
      if (r.method === "POST" && r.searchParams.has("uploadId")) return "complete";
      return r.method;
    });
    expect(kinds).toEqual(["initiate", "part-1:1024", "part-2:1024", "part-3:452", "complete"]);

    // Part uploads use UNSIGNED-PAYLOAD and carry valid signatures.
    for (const part of requests.filter((r) => r.method === "PUT")) {
      expect(part.headers.get("x-amz-content-sha256")).toBe("UNSIGNED-PAYLOAD");
      verifySignature(part);
    }
    expect(objects.get("db1/big.dump")?.body).toEqual(body);
    expect(uploads.size).toBe(0);
  });

  test("empty stream still completes as a single empty part", async () => {
    const storage = makeStorage(1024);
    await storage.putObject("db1/empty.dump", streamOf([]));
    expect(objects.get("db1/empty.dump")?.body.length).toBe(0);
    const partSizes = requests.filter((r) => r.method === "PUT").map((r) => r.body.length);
    expect(partSizes).toEqual([0]);
  });

  test("stream exactly a multiple of the part size adds no empty trailing part", async () => {
    const storage = makeStorage(1024);
    const body = new Uint8Array(2048).fill(7);
    await storage.putObject("db1/exact.dump", streamOf([body]));
    const partSizes = requests.filter((r) => r.method === "PUT").map((r) => r.body.length);
    expect(partSizes).toEqual([1024, 1024]);
    expect(objects.get("db1/exact.dump")?.body).toEqual(body);
  });

  test("a failing part aborts the upload and throws SintryError", async () => {
    const storage = makeStorage(1024);
    failPartNumber = 2;
    const body = new Uint8Array(2500).fill(3);
    await expect(storage.putObject("db1/fail.dump", streamOf([body]))).rejects.toBeInstanceOf(
      SintryError,
    );
    const abort = requests.find(
      (r) => r.method === "DELETE" && r.searchParams.has("uploadId"),
    );
    expect(abort).toBeDefined();
    expect(uploads.size).toBe(0);
    expect(objects.has("db1/fail.dump")).toBe(false);
  });

  test("provider errors surface status/code but never the secret", async () => {
    const storage = makeStorage(1024);
    failPartNumber = 1;
    try {
      await storage.putObject("db1/fail.dump", streamOf([new Uint8Array(10)]));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SintryError);
      expect((error as Error).message).toContain("500");
      expect((error as Error).message).toContain("InternalError");
      expect((error as Error).message).not.toContain(SECRET_KEY);
    }
  });
});
