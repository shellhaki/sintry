import { SintryError } from "./contracts.ts";

/**
 * SSRF guard for user-supplied hosts (connection strings, webhook URLs,
 * storage endpoints). Blocks private / loopback / link-local / metadata /
 * reserved IP literals and well-known internal names.
 *
 * Honest limit: this does not resolve DNS, so a public name that resolves
 * to a private address (rebinding) is not caught here. It stops the direct
 * forms an attacker would paste in. SINTRY_ALLOW_PRIVATE_HOSTS=1 disables
 * the check for dev/preview only (seeded private databases/buckets).
 */

export interface SsrfOptions {
  allowPrivateHosts?: boolean | undefined;
}

function ipv4Parts(host: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  return parts.every((p) => p >= 0 && p <= 255) ? parts : null;
}

function isPrivateIpv4(parts: number[]): boolean {
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true; // this-net, private, loopback
  if (a === 169 && b === 254) return true; // link-local incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT shared space
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 + TEST-NET-1 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return true; // benchmarking, TEST-NET-2
  if (a === 203 && b === 0) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function isPrivateIpv6(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "::1" || h === "::") return true;
  // IPv4-mapped / compatible forms: ::ffff:a.b.c.d
  const mapped = /^::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(h);
  if (mapped?.[1]) {
    const parts = ipv4Parts(mapped[1]);
    return parts ? isPrivateIpv4(parts) : true;
  }
  const first = h.split(":")[0] ?? "";
  const firstValue = first === "" ? 0 : Number.parseInt(first, 16);
  if (Number.isNaN(firstValue)) return true;
  if ((firstValue & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((firstValue & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((firstValue & 0xff00) === 0xff00) return true; // multicast
  if (h.startsWith("2001:db8:") || h === "2001:db8::") return true; // documentation
  if (h.startsWith("64:ff9b:")) return true; // NAT64 translation of embedded IPv4
  return false;
}

export function isPrivateOrReservedHost(rawHost: string): boolean {
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  host = host.replace(/\.$/, ""); // trailing-dot FQDN form
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal" ||
    host === "instance-data" ||
    !host.includes(".") && !host.includes(":")
  ) {
    // Bare names (no dot) resolve via search domains / container networks.
    return true;
  }
  const v4 = ipv4Parts(host);
  if (v4) return isPrivateIpv4(v4);
  if (host.includes(":")) return isPrivateIpv6(host);
  // Numeric single-label forms the URL parser may leave (e.g. 2130706433).
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/.test(host)) return true;
  return false;
}

export function assertPublicHost(host: string, opts: SsrfOptions = {}): void {
  if (opts.allowPrivateHosts) return;
  if (isPrivateOrReservedHost(host)) {
    throw new SintryError(
      "ssrf_blocked",
      "That host is a private, loopback or internal address. Sintry only connects to publicly reachable hosts.",
      400,
    );
  }
}

export interface HttpUrlOptions extends SsrfOptions {
  requireHttps?: boolean | undefined;
  /** Human label for error messages, e.g. "Webhook URL". */
  label?: string;
}

/** Validates a user-supplied http(s) URL that Sintry will fetch server-side. */
export function validateHttpUrlTarget(raw: string, opts: HttpUrlOptions = {}): URL {
  const label = opts.label ?? "URL";
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new SintryError("invalid_url", `${label} is not a valid URL.`, 400);
  }
  if (url.username || url.password) {
    throw new SintryError("invalid_url", `${label} must not contain a username or password.`, 400);
  }
  if (opts.requireHttps && url.protocol !== "https:" && !opts.allowPrivateHosts) {
    throw new SintryError("invalid_url", `${label} must use https.`, 400);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new SintryError("invalid_url", `${label} must use http or https.`, 400);
  }
  if (url.protocol === "http:" && !opts.allowPrivateHosts) {
    throw new SintryError("invalid_url", `${label} must use https.`, 400);
  }
  assertPublicHost(url.hostname, opts);
  return url;
}
