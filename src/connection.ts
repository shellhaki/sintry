import { SintryError, type Provider } from "./contracts.ts";
import { assertPublicHost } from "./ssrf.ts";

/**
 * Pure parsing of a customer Postgres connection string.
 *
 * Never echoes the password (or the input) back: errors and warnings are
 * plain words naming the fix, per docs/spec/backup-and-verification.md
 * ("Provider gotchas") and docs/spec/security.md (transport, credentials).
 */
export interface ParsedConnection {
  provider: Provider;
  host: string;
  port: number;
  database: string;
  username: string;
  sslmode: string | null;
  warnings: string[];
}

function invalid(message: string): SintryError {
  return new SintryError("invalid_connection_string", message, 400);
}

function decode(part: string, what: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw invalid(`The ${what} in that connection string is not valid URL encoding. Copy the string again from your provider.`);
  }
}

export interface ParseConnectionOptions {
  /**
   * Strict mode (API create/rotate/restore + worker use): reject private
   * hosts, unknown query params, and sslmode weaker than require.
   * Without it the parser only warns (legacy/display parsing).
   */
  enforce?: boolean | undefined;
  /** Dev/preview only (SINTRY_ALLOW_PRIVATE_HOSTS=1): seeded private hosts. */
  allowPrivateHosts?: boolean | undefined;
}

const ALLOWED_QUERY_PARAMS = new Set([
  "sslmode",
  "connect_timeout",
  "application_name",
  "channel_binding",
]);

export function parseConnectionString(
  input: string,
  opts: ParseConnectionOptions = {},
): ParsedConnection {
  const trimmed = input.trim();
  if (!/^postgres(ql)?:\/\//i.test(trimmed)) {
    throw invalid(
      "That does not look like a Postgres connection string. It should start with postgres:// or postgresql://.",
    );
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw invalid(
      "That connection string could not be read. Check for missing parts or unescaped special characters in the password, then copy it again from your provider.",
    );
  }

  const host = url.hostname.toLowerCase();
  if (!host) {
    throw invalid("That connection string has no host. It should look like postgres://user:password@host:5432/database.");
  }

  const username = decode(url.username, "username");
  if (!username) {
    throw invalid("That connection string has no username. Use the read-only backup role from the setup guide, not an empty user.");
  }

  const database = decode(url.pathname.replace(/^\//, ""), "database name");
  if (!database) {
    throw invalid("That connection string does not name a database. It should end with /your-database-name.");
  }

  const port = url.port === "" ? 5432 : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw invalid("The port in that connection string is not a valid port number.");
  }

  const sslmodeRaw = url.searchParams.get("sslmode");
  const sslmode = sslmodeRaw === null ? null : sslmodeRaw.toLowerCase();

  if (opts.enforce) {
    for (const key of url.searchParams.keys()) {
      if (!ALLOWED_QUERY_PARAMS.has(key.toLowerCase())) {
        throw invalid(
          `That connection string has an unsupported option (${key.toLowerCase()}). Remove it and use only sslmode=require; options like host or sslcert can redirect the connection.`,
        );
      }
    }
    if (url.hash) {
      throw invalid("That connection string has a # fragment. Remove everything after the # and copy it again.");
    }
    assertPublicHost(host, { allowPrivateHosts: opts.allowPrivateHosts });
    if (!opts.allowPrivateHosts) {
      if (sslmode !== "require" && sslmode !== "verify-ca" && sslmode !== "verify-full") {
        throw invalid(
          "That connection string must require TLS: add ?sslmode=require (or verify-full where your provider supports it). Sintry will not send credentials over an unencrypted connection.",
        );
      }
    }
  }

  const warnings: string[] = [];

  if (!url.password) {
    warnings.push("That connection string has no password. Sintry will not be able to connect unless the database accepts passwordless logins from outside.");
  }

  if (sslmode === null) {
    warnings.push("No sslmode is set, so the connection may not be encrypted. Add ?sslmode=require to the end of the connection string.");
  } else if (sslmode === "disable" || sslmode === "allow" || sslmode === "prefer") {
    warnings.push(`sslmode=${sslmode} does not guarantee an encrypted connection. Use sslmode=require (or verify-full where your provider supports it).`);
  } else if (sslmode !== "require" && sslmode !== "verify-ca" && sslmode !== "verify-full") {
    warnings.push(`sslmode=${sslmode} is not a value Sintry recognises. Use sslmode=require.`);
  }

  let provider: Provider = "generic";
  if (host === "neon.tech" || host.endsWith(".neon.tech")) {
    provider = "neon";
    if (host.includes("-pooler")) {
      warnings.push(
        "That is Neon's pooled connection host (it contains -pooler). Pooled connections can break pg_dump, so backups may fail. Use the direct (non-pooled) connection string from the Neon console instead.",
      );
    }
  } else if (
    host === "supabase.co" ||
    host.endsWith(".supabase.co") ||
    host === "pooler.supabase.com" ||
    host.endsWith(".pooler.supabase.com")
  ) {
    provider = "supabase";
    const isPooler = host.endsWith("pooler.supabase.com");
    if (isPooler && port === 6543) {
      warnings.push(
        "That is Supabase's transaction-mode pooler (port 6543). Transaction-mode pooling does not suit pg_dump, so backups may fail. Use the direct connection string, or the session-mode pooler on port 5432.",
      );
    } else if (isPooler && port !== 5432) {
      warnings.push(
        "That looks like a Supabase pooler connection on an unusual port. Use the direct connection string, or the session-mode pooler on port 5432; transaction mode (6543) does not suit pg_dump.",
      );
    }
    // Session-mode pooler (5432) and direct connections are fine: no warning.
  }

  if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
    warnings.push("That host is localhost. Sintry runs outside your machine and cannot reach a database that only listens locally; use a publicly reachable host and allowlist Sintry's egress IPs.");
  }

  return { provider, host, port, database, username, sslmode, warnings };
}
