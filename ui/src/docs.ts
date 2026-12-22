import { h, mark } from "./dom.ts";

/**
 * Sintry docs, served from the same SPA/deploy as landing + dashboard.
 * Reachable at #/docs[/:page] everywhere, and as the root experience on
 * docs.<domain> (hostname routing in main.ts). Content is data; strings
 * become text nodes via h(), never HTML.
 */

type Block =
  | { kind: "p"; text: string }
  | { kind: "h2"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "code"; title?: string; text: string }
  | { kind: "callout"; text: string }
  | { kind: "cards"; items: Array<{ title: string; text: string; href: string; visual: string }> }
  | { kind: "table"; rows: Array<[string, string]> }
  | { kind: "next"; items: Array<{ title: string; text: string; href: string }> };

export interface DocPage {
  slug: string;
  group: string;
  title: string;
  lede: string;
  blocks: Block[];
}

const ROLE_SQL = `CREATE ROLE sintry_backup LOGIN PASSWORD 'choose-a-strong-password';
GRANT pg_read_all_data TO sintry_backup;`;

export const DOC_PAGES: DocPage[] = [
  {
    slug: "home", group: "Start", title: "What is Sintry",
    lede: "Verified Postgres backups, in storage you control. Sintry backs up on a schedule, encrypts every copy, and restores each backup into a scratch database to prove it works — healthy means verified, never assumed.",
    blocks: [
      { kind: "h2", text: "Start here" },
      { kind: "cards", items: [
        { title: "Connect your first database", text: "Paste a connection string and land a verified backup in under five minutes.", href: "#/docs/getting-started", visual: "connect" },
        { title: "See the proof", text: "Checksum, scratch restore, tables and rows counted — every copy, every time.", href: "#/docs/verification", visual: "proof" },
        { title: "Bring your own bucket", text: "R2, S3 or any S3-compatible storage. Your bucket, your keys, your exit.", href: "#/docs/storage-encryption", visual: "bucket" },
      ]},
      { kind: "h2", text: "Run your backups" },
      { kind: "cards", items: [
        { title: "Providers", text: "Neon, Supabase, Railway, any Postgres 14–19.", href: "#/docs/providers", visual: "providers" },
        { title: "Retention", text: "24 hours, daily, weekly, monthly — the rings are the policy.", href: "#/docs/retention", visual: "rings" },
        { title: "Alerts & webhooks", text: "Loud when it matters, in plain words.", href: "#/docs/alerts-webhooks", visual: "alerts" },
        { title: "Team", text: "Members, admins, owners — roles enforced server-side.", href: "#/docs/team", visual: "team" },
        { title: "API", text: "Every dashboard action over HTTPS.", href: "#/docs/api", visual: "api" },
        { title: "Exit CLI", text: "Decrypt locally. No Sintry required.", href: "#/docs/exit", visual: "exit" },
      ]},
      { kind: "h2", text: "Why teams use Sintry" },
      { kind: "table", rows: [
        ["Restore-tested, every copy", "A backup only counts as healthy after a scratch restore proves it."],
        ["Provider independence", "Copies live in storage you control, independent of your database provider."],
        ["Honest frequency", "15-minute intervals on small databases, load guards on large ones."],
        ["Gotchas handled", "Neon pooler, Supabase transaction mode and friends are caught before the first dump."],
        ["Exit any time", "Manifest beside every backup; decrypt locally with the master key."],
      ]},
      { kind: "h2", text: "Next steps" },
      { kind: "next", items: [
        { title: "Getting started", text: "First verified backup in five minutes.", href: "#/docs/getting-started" },
        { title: "Connect a database", text: "Connection strings, intervals, load guards.", href: "#/docs/connect" },
        { title: "Verification proof", text: "What the proof actually checks.", href: "#/docs/verification" },
      ]},
    ],
  },
  {
    slug: "getting-started", group: "Start", title: "Getting started",
    lede: "Connect a Postgres database, land the first encrypted backup, and see it restore-tested — in under five minutes.",
    blocks: [
      { kind: "h2", text: "How Sintry works" },
      { kind: "p", text: "Sintry backs up your Postgres on a schedule with pg_dump, encrypts every copy with AES-256-GCM, writes it to storage you control, then restores it into a throwaway scratch database and counts what came back. A database only counts as healthy when its latest backup passed that proof." },
      { kind: "h2", text: "First backup" },
      { kind: "list", items: [
        "Sign in with your email — Sintry sends a 6-digit code, no password.",
        "Click Connect database and paste a connection string (see provider notes).",
        "Pick a backup interval and where copies land: Sintry-managed storage or your own bucket.",
        "Sintry queues the first backup immediately, then verifies it by scratch restore.",
        "Open the database to see the proof: checksum, size, tables and rows counted.",
      ]},
      { kind: "callout", text: "Use a read-only role. Sintry never needs write access to your database." },
      { kind: "code", title: "Read-only role", text: ROLE_SQL },
    ],
  },
  {
    slug: "connect", group: "Start", title: "Connect a database",
    lede: "One connection string is all Sintry needs. The provider is detected from the hostname.",
    blocks: [
      { kind: "p", text: "Paste a postgres:// connection string with sslmode=require. Sintry checks it before saving: pooled hosts that break pg_dump are flagged with plain-words warnings, and the string is envelope-encrypted at rest and never shown again." },
      { kind: "code", title: "Connection string shape", text: "postgres://sintry_backup:••••@host:5432/database?sslmode=require" },
      { kind: "h2", text: "Intervals and load guards" },
      { kind: "p", text: "Intervals start at 15 minutes for small databases. Sintry slows down automatically if dumps take long — never more often than 3× the last dump duration — and only one dump runs per database at a time. Prefer a replica connection string for large production databases." },
      { kind: "h2", text: "Rotating credentials" },
      { kind: "p", text: "Admins can replace a database's connection string from its Settings tab without losing backup history." },
    ],
  },
  {
    slug: "providers", group: "Start", title: "Providers",
    lede: "Neon, Supabase, Railway, or any Postgres 14–19.",
    blocks: [
      { kind: "h2", text: "Neon" },
      { kind: "p", text: "Use the direct (non-pooled) connection string — the host must not contain -pooler. Pooled connections can break pg_dump." },
      { kind: "h2", text: "Supabase" },
      { kind: "p", text: "Use the direct connection or the session-mode pooler on port 5432, not transaction pooling on 6543. Note: Supabase Storage files are not part of a database backup." },
      { kind: "h2", text: "Railway" },
      { kind: "p", text: "Use the public TCP proxy connection string so Sintry's worker can reach the database." },
      { kind: "h2", text: "Any Postgres 14–19" },
      { kind: "p", text: "Any reachable host with TLS works. If your database sits behind a firewall, allowlist Sintry's worker egress IPs (shown on the Integrations page) and use the read-only role below." },
      { kind: "code", title: "Read-only role (all providers)", text: ROLE_SQL },
    ],
  },
  {
    slug: "verification", group: "Core", title: "Verification proof",
    lede: "A backup you haven't restored is a hope, not a backup.",
    blocks: [
      { kind: "p", text: "Every backup is verified the same way: the stored object's checksum and size are checked against the manifest, then the backup is restored with pg_restore into a scratch database and its contents are counted — tables, indexes, sequences and estimated rows." },
      { kind: "list", items: [
        "Checksum and size match the manifest recorded at backup time.",
        "pg_restore exits cleanly into a throwaway database.",
        "Schema fingerprint (tables / indexes / sequences / rows) is recorded as proof.",
        "A failed proof marks the database failing and pages you — it never shows as healthy.",
      ]},
      { kind: "p", text: "Open any backup in the dashboard to see its proof, download the encrypted copy, restore it to a new database, or roll the source back to that restore point. Restoring or rolling back over the source first takes a labeled pre-restore safety backup; if it fails, the destructive restore is blocked. Restore points are discrete verified backups, not continuous point-in-time recovery." },
    ],
  },
  {
    slug: "storage-encryption", group: "Core", title: "Storage & encryption",
    lede: "Your bucket. Your keys. Your exit.",
    blocks: [
      { kind: "p", text: "Copies land in Sintry-managed storage or your own S3-compatible bucket (Cloudflare R2, AWS S3, Backblaze B2, Hetzner and friends). Bring-your-own credentials are used write-first and tested before the first backup." },
      { kind: "h2", text: "Envelope encryption" },
      { kind: "p", text: "Each backup gets a fresh AES-256-GCM data key. The data key is wrapped by Sintry's master key, which never touches your bucket. Objects are multipart-uploaded with their SHA-256 recorded, and a manifest sidecar sits beside every backup in the bucket." },
      { kind: "callout", text: "Leave Sintry any time: download the encrypted copy plus its manifest and decrypt locally with the exit CLI — no Sintry required." },
    ],
  },
  {
    slug: "retention", group: "Core", title: "Retention",
    lede: "The eye rings are the policy.",
    blocks: [
      { kind: "list", items: [
        "Every backup kept for 24 hours.",
        "Then one daily copy for 7 days.",
        "Then one weekly copy for 4 weeks.",
        "Then one monthly copy for 6 months.",
      ]},
      { kind: "p", text: "Retention is editable per database. Pruning deletes from each backup's own bucket, and the newest verified backup is never deleted." },
    ],
  },
  {
    slug: "alerts-webhooks", group: "Core", title: "Alerts & webhooks",
    lede: "Loud when it matters, in plain words.",
    blocks: [
      { kind: "p", text: "Sintry alerts by email and signed webhook when a backup fails after retries, a backup is overdue beyond 2× its interval, a verification fails, the copy size drops more than 50%, or the connection breaks. Alerts can be acknowledged and resolved in the dashboard; resolved notifications are sent too." },
      { kind: "h2", text: "Webhook payload" },
      { kind: "p", text: "Webhooks are POSTed as JSON with an HMAC signature header and a stable event id, and retried with backoff. The signing secret is shown once at creation." },
      { kind: "code", title: "Example payload", text: `{
  "id": "evt_…",
  "type": "verification.failed",
  "database": "staging",
  "message": "Last verification failed. Last good copy 09:02.",
  "createdAt": "2026-12-21T19:14:00Z"
}` },
    ],
  },
  {
    slug: "team", group: "Core", title: "Team",
    lede: "Invite people with the role they need — no more.",
    blocks: [
      { kind: "list", items: [
        "Member: read everything, back up now, own profile.",
        "Admin: + connect databases, policy, storage, webhooks, invites, alert ack/resolve.",
        "Owner: + restore, download, manifest export, delete database, rename workspace.",
      ]},
      { kind: "p", text: "Invite by email from Settings → Team. The invitee signs in with that email and lands in your workspace with the invited role. Pending invites expire after 7 days and can be revoked; removing a member kills their sessions." },
    ],
  },
  {
    slug: "api", group: "Developers", title: "API reference",
    lede: "The dashboard is a client of the same API. Session-cookie auth, org-scoped, plain-words errors.",
    blocks: [
      { kind: "p", text: "Base URL: https://api.nikka.boxd.sh (production split) — same-origin /v1 in preview. Errors are { error: { code, message } }. Lists that grow use cursor pagination." },
      { kind: "code", title: "Endpoints", text: `POST   /v1/auth/request-code        { email }
POST   /v1/auth/verify              { email, code }
POST   /v1/auth/logout
GET    /v1/me            PATCH /v1/me
GET    /v1/org           PATCH /v1/org
GET    /v1/team
POST   /v1/team/invites             { email, role }
DELETE /v1/team/invites/:id
DELETE /v1/team/members/:id
POST   /v1/databases/test-connection { connectionString }
POST   /v1/databases                GET /v1/databases
GET    /v1/databases/:id            PATCH /v1/databases/:id
DELETE /v1/databases/:id
POST   /v1/databases/:id/backup-now
GET    /v1/databases/:id/backups?cursor=
GET    /v1/databases/:id/policy     PUT /v1/databases/:id/policy
GET    /v1/storage-targets          POST /v1/storage-targets
PATCH  /v1/storage-targets/:id      DELETE /v1/storage-targets/:id
POST   /v1/storage-targets/:id/test
GET    /v1/backups/:id
GET    /v1/backups/:id/verifications
GET    /v1/backups/:id/manifest
POST   /v1/backups/:id/download
POST   /v1/backups/:id/restore
POST   /v1/backups/:id/rollback
GET    /v1/alerts
POST   /v1/alerts/:id/ack           POST /v1/alerts/:id/resolve
GET    /v1/webhooks                 POST /v1/webhooks
POST   /v1/webhooks/:id/test        DELETE /v1/webhooks/:id
GET    /v1/jobs/:id
GET    /v1/audit-events?limit=&cursor=
GET    /v1/health` },
    ],
  },
  {
    slug: "exit", group: "Developers", title: "Exit / decrypt CLI",
    lede: "Your backups stay yours, with or without Sintry.",
    blocks: [
      { kind: "p", text: "Every backup object <key>.dump.gz.enc has a manifest sidecar beside it in the same bucket. With the object, the manifest and the master key, decrypt locally — the tool verifies size and SHA-256 against the manifest before decrypting." },
      { kind: "code", title: "Decrypt a backup", text: `SINTRY_MASTER_KEY=<base64 master key> bun run scripts/decrypt-backup.ts \\
  --manifest backup.dump.gz.enc.manifest.json \\
  --input backup.dump.gz.enc \\
  --output backup.dump
pg_restore --dbname=postgres://... backup.dump` },
    ],
  },
  {
    slug: "faq", group: "Developers", title: "FAQ",
    lede: "Short answers.",
    blocks: [
      { kind: "h2", text: "Does Sintry write to my database?" },
      { kind: "p", text: "No. Connect with a read-only role (pg_read_all_data). Backups are pg_dump reads; verification restores happen in Sintry's scratch database, never yours." },
      { kind: "h2", text: "What if my provider disappears?" },
      { kind: "p", text: "Your encrypted copies live in storage you control, with manifests beside them. Restore to any Postgres 14–19, or decrypt locally with the exit CLI." },
      { kind: "h2", text: "How often can I back up?" },
      { kind: "p", text: "From every 15 minutes on small databases, with load guards that stretch the interval automatically when dumps take long." },
      { kind: "h2", text: "Is point-in-time recovery supported?" },
      { kind: "p", text: "Not yet — Sintry is scheduled logical backups with restore proof. PITR via logical replication is on the roadmap." },
    ],
  },
];

export function docsHref(): string {
  // Production frontend host gets the docs subdomain; preview/dev stays in-app.
  if (typeof window !== "undefined" && window.location.hostname === "sintry.nikka.boxd.sh") {
    return "https://docs.nikka.boxd.sh/";
  }
  return "#/docs";
}

function codeBlock(title: string | undefined, text: string): HTMLElement {
  const copy = h("button", { class: "docs-copy", type: "button" }, "Copy") as HTMLButtonElement;
  copy.addEventListener("click", () => {
    void navigator.clipboard?.writeText(text).then(() => {
      copy.textContent = "Copied";
      setTimeout(() => { copy.textContent = "Copy"; }, 1600);
    });
  });
  return h("figure", { class: "docs-code" },
    h("figcaption", {}, h("span", {}, title ?? "Code"), copy),
    h("pre", {}, h("code", {}, text)));
}

const slugify = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-");

function cardVisual(kind: string): HTMLElement {
  // Plain CSS/SVG visual panels (Mintlify card imagery slot), Sintry-owned.
  const labels: Record<string, string[]> = {
    connect: ["postgres://…@host:5432/db", "✓ direct host", "✓ read-only role"],
    proof: ["Dump ✓", "Encrypt ✓", "Restore ✓", "Proof ✓"],
    bucket: ["s3://your-bucket", "production/…dump.gz.enc", "VERIFIED"],
    providers: ["Neon", "Supabase", "Railway", "Postgres 14–19"],
    rings: ["24h", "daily", "weekly", "monthly"],
    alerts: ["verification.failed", "staging — paged", "last good copy 09:02"],
    team: ["owner", "admin", "member"],
    api: ["POST /v1/databases", "GET /v1/backups/:id", "200 OK"],
    exit: ["decrypt-backup.ts", "sha256 ✓", "pg_restore"],
  };
  return h("div", { class: "docs-card-visual", "aria-hidden": "true" },
    mark(34),
    h("div", { class: "docs-card-lines" },
      ...(labels[kind] ?? []).map((line) => h("span", {}, line))));
}

export function docsScreen(slug: string): HTMLElement {
  const page = DOC_PAGES.find((p) => p.slug === slug) ?? DOC_PAGES[0]!;
  const groups = [...new Set(DOC_PAGES.map((p) => p.group))];

  const nav = h("nav", { class: "docs-nav", "aria-label": "Documentation" });
  const search = h("input", {
    class: "docs-search", type: "search", placeholder: "Search…",
    "aria-label": "Search documentation",
  }) as HTMLInputElement;

  const drawNav = (query: string) => {
    const q = query.trim().toLowerCase();
    const children: HTMLElement[] = [];
    for (const group of groups) {
      const pages = DOC_PAGES.filter((p) =>
        p.group === group &&
        (!q || `${p.title} ${p.lede}`.toLowerCase().includes(q)));
      if (pages.length === 0) continue;
      children.push(h("p", { class: "docs-nav-group" }, group));
      for (const p of pages) {
        children.push(h("a", {
          class: `docs-nav-link${p.slug === page.slug ? " docs-nav-on" : ""}`,
          href: `#/docs/${p.slug}`,
          ...(p.slug === page.slug ? { "aria-current": "page" } : {}),
        }, p.title));
      }
    }
    if (children.length === 0) children.push(h("p", { class: "docs-nav-empty" }, "Nothing matches."));
    nav.replaceChildren(...children);
  };
  search.addEventListener("input", () => drawNav(search.value));
  drawNav("");

  const headings = page.blocks.filter((b) => b.kind === "h2") as Array<{ kind: "h2"; text: string }>;
  const toc = h("aside", { class: "docs-toc", "aria-label": "On this page" },
    h("p", { class: "docs-toc-title" }, "On this page"),
    ...headings.map((heading) => {
      const link = h("a", { class: "docs-toc-link", href: `#/docs/${page.slug}` }, heading.text);
      link.addEventListener("click", (event) => {
        event.preventDefault();
        document.getElementById(`docs-${slugify(heading.text)}`)
          ?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      return link;
    }));

  const article = h("article", { class: "docs-article" },
    h("p", { class: "docs-eyebrow" }, page.group),
    h("h1", {}, page.title),
    h("p", { class: "docs-lede" }, page.lede),
    ...page.blocks.map((block) => {
      if (block.kind === "h2") return h("h2", { id: `docs-${slugify(block.text)}` }, block.text);
      if (block.kind === "list") return h("ul", {}, ...block.items.map((item) => h("li", {}, item)));
      if (block.kind === "code") return codeBlock(block.title, block.text);
      if (block.kind === "callout") return h("aside", { class: "docs-callout" }, block.text);
      if (block.kind === "cards") {
        return h("div", { class: "docs-cards" },
          ...block.items.map((item) => h("a", { class: "docs-card", href: item.href },
            cardVisual(item.visual),
            h("span", { class: "docs-card-title" }, item.title),
            h("span", { class: "docs-card-text" }, item.text))));
      }
      if (block.kind === "table") {
        return h("table", { class: "docs-table" },
          h("tbody", {}, ...block.rows.map(([a, b]) =>
            h("tr", {}, h("th", { scope: "row" }, a), h("td", {}, b)))));
      }
      if (block.kind === "next") {
        return h("div", { class: "docs-next" },
          ...block.items.map((item) => h("a", { class: "docs-next-card", href: item.href },
            h("span", { class: "docs-card-title" }, item.title),
            h("span", { class: "docs-card-text" }, item.text),
            h("span", { class: "docs-next-arrow", "aria-hidden": "true" }, "→"))));
      }
      return h("p", {}, block.text);
    }));

  return h("div", { class: "docs" },
    h("header", { class: "docs-top" },
      h("a", { class: "docs-brand", href: "#/welcome", "aria-label": "Sintry home" },
        mark(22), h("span", {}, "sintry"), h("span", { class: "docs-brand-tag" }, "Docs")),
      h("div", { class: "docs-top-search" }, search),
      h("div", { class: "docs-top-actions" },
        h("a", { class: "docs-top-link", href: "#/" }, "Dashboard"),
        h("a", { class: "docs-cta", href: "#/login" }, "Connect a database"))),
    h("div", { class: "docs-layout" },
      h("aside", { class: "docs-side" }, nav),
      article,
      toc));
}
