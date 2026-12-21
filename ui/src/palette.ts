export interface PaletteItem { label: string; hint: string; path: string }

export const PALETTE_ITEMS: PaletteItem[] = [
  { label: "Overview", hint: "Metrics, proof and what needs attention", path: "#/" },
  { label: "Databases", hint: "Every watched database and its health", path: "#/databases" },
  { label: "Connect database", hint: "Neon, Supabase or generic Postgres", path: "#/connect" },
  { label: "Storage", hint: "Managed and bring-your-own buckets", path: "#/storage" },
  { label: "Alerts", hint: "Failures and verification problems", path: "#/alerts" },
  { label: "Settings", hint: "Profile, workspace and webhooks", path: "#/settings" },
  { label: "Team", hint: "Members and invites", path: "#/settings/team" },
  { label: "Audit log", hint: "Activity: connects, backups, downloads", path: "#/settings/audit" },
];

/** Case-insensitive substring match over label + hint; empty query lists all. */
export function filterPalette(query: string, items: PaletteItem[] = PALETTE_ITEMS): PaletteItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter((item) => `${item.label} ${item.hint}`.toLowerCase().includes(q));
}
