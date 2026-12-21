import { SintryError } from "./contracts.ts";

/**
 * Opaque cursor pagination over (created_at DESC, id DESC). The cursor is
 * base64url JSON {c, i}; clients treat it as opaque and pass it back.
 * Ordering has a unique tie-breaker (id) so pages never skip/duplicate
 * rows that share a timestamp.
 */
export interface Cursor {
  createdAt: string;
  id: string;
}

function base64UrlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): string {
  const standard = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function encodeCursor(createdAt: string, id: string): string {
  return base64UrlEncode(JSON.stringify({ c: createdAt, i: id }));
}

export function decodeCursor(raw: string): Cursor {
  try {
    const parsed = JSON.parse(base64UrlDecode(raw)) as { c?: unknown; i?: unknown };
    if (typeof parsed.c !== "string" || typeof parsed.i !== "string" || !parsed.c || !parsed.i) {
      throw new Error("bad cursor");
    }
    if (Number.isNaN(new Date(parsed.c).getTime())) throw new Error("bad cursor date");
    return { createdAt: new Date(parsed.c).toISOString(), id: parsed.i };
  } catch {
    throw new SintryError("validation_error", "cursor: is not a valid pagination cursor", 400);
  }
}

/**
 * Slices one page out of rows fetched with limit+1 and reports nextCursor.
 * Rows must carry created_at (or opened_at via createdAtOf) and id.
 */
export function pageOf<T extends { id: string }>(
  rows: T[],
  limit: number,
  createdAtOf: (row: T) => string | Date,
): { page: T[]; nextCursor: string | null } {
  if (rows.length <= limit) return { page: rows, nextCursor: null };
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  if (!last) return { page, nextCursor: null };
  const created = createdAtOf(last);
  return {
    page,
    nextCursor: encodeCursor(
      created instanceof Date ? created.toISOString() : new Date(created).toISOString(),
      last.id,
    ),
  };
}
