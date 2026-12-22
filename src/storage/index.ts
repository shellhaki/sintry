import { z } from "zod";
import { SintryError } from "../contracts";

/**
 * Minimal S3-compatible client with SigV4 signing via Web Crypto.
 * No AWS SDK and no Node `Buffer`, so it runs on Workers and Bun.
 *
 * - Path-style addressing (`endpoint/bucket/key`) for generic S3 compatibility
 *   (AWS, R2, Backblaze, MinIO, customer buckets). An endpoint may carry a
 *   base path prefix, which is preserved.
 * - Small in-memory puts sign the SHA-256 payload hash; multipart part uploads
 *   (whose bytes originate from a stream) and presigned URLs use
 *   UNSIGNED-PAYLOAD.
 * - Streaming puts always use multipart upload: initiate, parts of
 *   `partSizeBytes` (default 8 MiB, so every part except the last is >= the
 *   5 MiB S3 minimum), complete; abort on any failure so no orphan parts are
 *   billed. `partSizeBytes` may be lowered for tests or providers that allow
 *   smaller parts.
 * - Errors are SintryError carrying the HTTP status and the provider's error
 *   code only — never credentials, signatures or response bodies.
 */

export interface StorageConfig {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  /** Multipart part size. Default 8 MiB. Lower only for tests / permissive providers. */
  partSizeBytes?: number;
}

/**
 * Repairs two copy-paste endpoint typos seen in production secrets:
 * a single slash after the scheme (`https:/host`) and a duplicated
 * Cloudflare R2 suffix (`<acct>.r2.cloudflarestorage.com.r2.…`), which
 * otherwise fails DNS/TLS and surfaces only as "could not reach the
 * storage endpoint". Anything else is left for schema validation.
 */
export function normalizeStorageEndpoint(value: string): string {
  let endpoint = value.trim().replace(/^(https?):\/(?!\/)/i, "$1://");
  endpoint = endpoint.replace(
    /(\.r2\.cloudflarestorage\.com)(\.r2\.cloudflarestorage\.com)+(?=[:/?#]|$)/i,
    "$1",
  );
  return endpoint;
}

const DEFAULT_REGION = "us-east-1";
const DEFAULT_PART_SIZE = 8 * 1024 * 1024;
const MAX_PARTS = 10000;
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const configSchema = z.object({
  endpoint: z
    .string()
    .url()
    .refine((v) => {
      try {
        const url = new URL(v);
        return (
          (url.protocol === "https:" || url.protocol === "http:") &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash
        );
      } catch {
        return false;
      }
    }, "endpoint must be an http(s) URL without credentials, query or fragment"),
  bucket: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "bucket name is invalid"),
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
  region: z
    .string()
    .regex(/^[A-Za-z0-9-]+$/)
    .optional(),
  partSizeBytes: z
    .number()
    .int()
    .min(1)
    .max(5 * 1024 * 1024 * 1024)
    .optional(),
});

function storageError(message: string, status = 502): SintryError {
  return new SintryError("storage_error", message, status);
}

/** AWS SigV4 URI encoding: everything except A-Za-z0-9 and - _ . ~ is %XX. */
function awsEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
}

function validateKey(key: string): string {
  if (typeof key !== "string" || key.length === 0 || key.length > 1024) {
    throw storageError("Storage object key is invalid.", 400);
  }
  if (key.startsWith("/") || key.includes("\\") || /[\u0000-\u001f\u007f]/.test(key)) {
    throw storageError("Storage object key is invalid.", 400);
  }
  // "." / ".." segments would be normalised away by URL parsing and could
  // escape the bucket prefix; empty segments ("a//b") are rejected too.
  if (key.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw storageError("Storage object key is invalid.", 400);
  }
  return key;
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return hex(new Uint8Array(digest));
}

async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(data));
  return new Uint8Array(signature);
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function xmlUnescape(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function xmlTag(body: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(body);
  return match?.[1] === undefined ? undefined : xmlUnescape(match[1].trim());
}

interface SignedRequestOptions {
  method: string;
  key?: string;
  query?: Record<string, string>;
  body?: Uint8Array | string;
  contentType?: string;
  /** Sign UNSIGNED-PAYLOAD instead of the body hash (streamed parts). */
  unsignedPayload?: boolean;
}

export class S3Storage {
  private readonly endpoint: string;
  private readonly bucket: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly region: string;
  private readonly partSizeBytes: number;
  private readonly fetchFn: typeof fetch;

  constructor(config: StorageConfig, fetchFn?: typeof fetch) {
    const parsed = configSchema.safeParse({
      ...config,
      endpoint: normalizeStorageEndpoint(config.endpoint),
    });
    if (!parsed.success) {
      const fields = [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? "config")))];
      throw storageError(`Invalid storage configuration: ${fields.join(", ")}.`, 500);
    }
    this.endpoint = parsed.data.endpoint.replace(/\/+$/, "");
    this.bucket = parsed.data.bucket;
    this.accessKeyId = parsed.data.accessKeyId;
    this.secretAccessKey = parsed.data.secretAccessKey;
    this.region = parsed.data.region ?? DEFAULT_REGION;
    this.partSizeBytes = parsed.data.partSizeBytes ?? DEFAULT_PART_SIZE;
    // Always wrap: calling fetch as this.fetchFn() loses its binding and
    // throws Illegal invocation in Cloudflare Workers. The API passes
    // `deps.fetchFn ?? fetch` in explicitly, so wrapping only the default
    // left the storage-page write test broken while direct probes passed.
    const impl = fetchFn;
    this.fetchFn = ((input: RequestInfo | URL, init?: RequestInit) =>
      impl ? impl.call(globalThis, input, init) : fetch(input, init)) as typeof fetch;
  }

  private objectUrl(key: string): URL {
    const encodedKey = validateKey(key).split("/").map(awsEncode).join("/");
    return new URL(`${this.endpoint}/${awsEncode(this.bucket)}/${encodedKey}`);
  }

  private bucketUrl(): URL {
    return new URL(`${this.endpoint}/${awsEncode(this.bucket)}`);
  }

  private async signingKey(dateStamp: string): Promise<Uint8Array> {
    let key = await hmac(new TextEncoder().encode(`AWS4${this.secretAccessKey}`), dateStamp);
    key = await hmac(key, this.region);
    key = await hmac(key, "s3");
    key = await hmac(key, "aws4_request");
    return key;
  }

  private async signature(
    canonicalRequest: string,
    amzDate: string,
    dateStamp: string,
  ): Promise<string> {
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      await sha256Hex(canonicalRequest),
    ].join("\n");
    return hex(await hmac(await this.signingKey(dateStamp), stringToSign));
  }

  private canonicalQuery(query: Record<string, string>): string {
    return Object.keys(query)
      .sort()
      .map((name) => `${awsEncode(name)}=${awsEncode(query[name] ?? "")}`)
      .join("&");
  }

  /** Build a signed request and execute it. Throws SintryError on network failure. */
  private async request(options: SignedRequestOptions): Promise<Response> {
    const url = options.key === undefined ? this.bucketUrl() : this.objectUrl(options.key);
    const query = options.query ?? {};
    const queryString = this.canonicalQuery(query);
    if (queryString) url.search = queryString;

    const now = new Date();
    const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = options.unsignedPayload
      ? UNSIGNED_PAYLOAD
      : options.body === undefined
        ? EMPTY_SHA256
        : await sha256Hex(options.body);

    const headers: Record<string, string> = {
      host: url.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    if (options.contentType !== undefined) headers["content-type"] = options.contentType;
    const signedHeaderNames = Object.keys(headers).sort();
    const canonicalHeaders = signedHeaderNames.map((name) => `${name}:${headers[name]}\n`).join("");
    const canonicalRequest = [
      options.method,
      url.pathname,
      queryString,
      canonicalHeaders,
      signedHeaderNames.join(";"),
      payloadHash,
    ].join("\n");
    const signature = await this.signature(canonicalRequest, amzDate, dateStamp);
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;

    // Per-request timeout; manual redirects as SSRF bounce guard.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    const init: RequestInit = {
      method: options.method,
      signal: controller.signal,
      redirect: "manual",
      headers: {
        authorization:
          `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, ` +
          `SignedHeaders=${signedHeaderNames.join(";")}, Signature=${signature}`,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
        ...(options.contentType !== undefined ? { "content-type": options.contentType } : {}),
      },
    };
    if (options.body !== undefined) {
      init.body = typeof options.body === "string" ? options.body : new Uint8Array(options.body);
    }
    try {
      return await this.fetchFn(url.toString(), init);
    } catch (err) {
      // Error name only (TypeError/AbortError/...): diagnosable, no
      // endpoint, credentials or provider body leaks.
      const name = err instanceof Error && /^[A-Za-z]+$/.test(err.name) ? ` (${err.name})` : "";
      throw storageError(`Storage request failed: could not reach the storage endpoint${name}.`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Turn a non-2xx response into a SintryError with status + provider code only. */
  private async fail(response: Response, action: string): Promise<never> {
    let code: string | undefined;
    try {
      const body = (await response.text()).slice(0, 8192);
      const found = xmlTag(body, "Code");
      if (found && /^[A-Za-z0-9._-]+$/.test(found)) code = found;
    } catch {
      // Body unreadable; status alone is enough.
    }
    const suffix = code ? ` (${code})` : "";
    throw storageError(
      `Storage ${action} failed with status ${response.status}${suffix}.`,
      response.status === 404 ? 404 : 502,
    );
  }

  async putObject(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    contentType?: string,
  ): Promise<{ etag?: string }> {
    validateKey(key);
    if (body instanceof Uint8Array) {
      const response = await this.request({
        method: "PUT",
        key,
        body,
        contentType: contentType ?? "application/octet-stream",
      });
      if (!response.ok) await this.fail(response, "upload");
      const etag = response.headers.get("etag")?.trim();
      return etag ? { etag } : {};
    }
    return this.putStream(key, body, contentType);
  }

  private async putStream(
    key: string,
    body: ReadableStream<Uint8Array>,
    contentType?: string,
  ): Promise<{ etag?: string }> {
    const initiate = await this.request({
      method: "POST",
      key,
      query: { uploads: "" },
      contentType: contentType ?? "application/octet-stream",
    });
    if (!initiate.ok) await this.fail(initiate, "multipart initiate");
    const uploadId = xmlTag(await initiate.text(), "UploadId");
    if (!uploadId) throw storageError("Storage multipart initiate returned no upload id.");

    const parts: { partNumber: number; etag: string }[] = [];
    const reader = body.getReader();
    try {
      let buffered: Uint8Array = new Uint8Array(0);
      const uploadPart = async (bytes: Uint8Array): Promise<void> => {
        if (parts.length >= MAX_PARTS) {
          throw storageError("Storage upload exceeds the maximum number of parts.", 400);
        }
        const partNumber = parts.length + 1;
        const response = await this.request({
          method: "PUT",
          key,
          query: { partNumber: String(partNumber), uploadId },
          body: bytes,
          unsignedPayload: true,
        });
        if (!response.ok) await this.fail(response, "multipart part upload");
        const etag = response.headers.get("etag")?.trim();
        if (!etag) throw storageError("Storage part upload returned no ETag.");
        parts.push({ partNumber, etag });
      };

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array)) {
          throw storageError("Upload stream must yield bytes.", 400);
        }
        if (value.length === 0) continue;
        const merged = new Uint8Array(buffered.length + value.length);
        merged.set(buffered, 0);
        merged.set(value, buffered.length);
        buffered = merged;
        while (buffered.length >= this.partSizeBytes) {
          const part = buffered.slice(0, this.partSizeBytes);
          buffered = buffered.slice(this.partSizeBytes);
          await uploadPart(part);
        }
      }
      // Last part: the remainder, or a single empty part for an empty stream.
      if (buffered.length > 0 || parts.length === 0) {
        await uploadPart(buffered);
      }

      const completeBody =
        "<CompleteMultipartUpload>" +
        parts
          .map(
            (part) =>
              `<Part><PartNumber>${part.partNumber}</PartNumber>` +
              `<ETag>${xmlEscape(part.etag)}</ETag></Part>`,
          )
          .join("") +
        "</CompleteMultipartUpload>";
      const complete = await this.request({
        method: "POST",
        key,
        query: { uploadId },
        body: completeBody,
        contentType: "application/xml",
      });
      if (!complete.ok) await this.fail(complete, "multipart complete");
      const completeText = await complete.text();
      // S3 can report completion errors inside a 200 response body.
      if (/<Error>/.test(completeText)) {
        const code = xmlTag(completeText, "Code");
        const suffix = code && /^[A-Za-z0-9._-]+$/.test(code) ? ` (${code})` : "";
        throw storageError(`Storage multipart complete failed${suffix}.`);
      }
      const etag = xmlTag(completeText, "ETag");
      return etag ? { etag } : {};
    } catch (error) {
      try {
        await reader.cancel();
      } catch {
        // Reader already closed/errored; abort below is what matters.
      }
      // Best-effort abort so incomplete parts are not left (and billed).
      try {
        const abort = await this.request({
          method: "DELETE",
          key,
          query: { uploadId },
        });
        await abort.text().catch(() => undefined);
      } catch {
        // Preserve the original failure.
      }
      if (error instanceof SintryError) throw error;
      throw storageError("Storage upload failed.");
    } finally {
      reader.releaseLock();
    }
  }

  async getObject(key: string): Promise<ReadableStream<Uint8Array>> {
    const response = await this.request({ method: "GET", key });
    if (!response.ok) await this.fail(response, "download");
    if (!response.body) throw storageError("Storage download returned no body.");
    return response.body as ReadableStream<Uint8Array>;
  }

  async headObject(key: string): Promise<{ sizeBytes: number; etag?: string } | null> {
    const response = await this.request({ method: "HEAD", key });
    if (response.status === 404) return null;
    if (!response.ok) await this.fail(response, "head");
    const length = Number(response.headers.get("content-length"));
    if (!Number.isFinite(length) || length < 0) {
      throw storageError("Storage head returned no valid content length.");
    }
    const etag = response.headers.get("etag")?.trim();
    return etag ? { sizeBytes: length, etag } : { sizeBytes: length };
  }

  async deleteObject(key: string): Promise<void> {
    const response = await this.request({ method: "DELETE", key });
    if (!response.ok && response.status !== 404) await this.fail(response, "delete");
  }

  async presignGet(key: string, expiresSeconds: number): Promise<string> {
    if (!Number.isInteger(expiresSeconds) || expiresSeconds < 1 || expiresSeconds > 604800) {
      throw storageError("Presigned URL expiry must be between 1 and 604800 seconds.", 400);
    }
    const url = this.objectUrl(key);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const dateStamp = amzDate.slice(0, 8);
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const query: Record<string, string> = {
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${this.accessKeyId}/${scope}`,
      "X-Amz-Date": amzDate,
      "X-Amz-Expires": String(expiresSeconds),
      "X-Amz-SignedHeaders": "host",
    };
    const canonicalRequest = [
      "GET",
      url.pathname,
      this.canonicalQuery(query),
      `host:${url.host}\n`,
      "host",
      UNSIGNED_PAYLOAD,
    ].join("\n");
    const signature = await this.signature(canonicalRequest, amzDate, dateStamp);
    url.search = `${this.canonicalQuery(query)}&X-Amz-Signature=${signature}`;
    return url.toString();
  }

  /** Put then delete a random probe object; throws SintryError if either fails. */
  async testWrite(): Promise<void> {
    const random = new Uint8Array(16);
    crypto.getRandomValues(random);
    const key = `.sintry-probe/${hex(random)}`;
    await this.putObject(key, new TextEncoder().encode("sintry storage probe"), "text/plain");
    await this.deleteObject(key);
  }
}
