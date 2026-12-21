import { h, healthBadge, icon, mark } from "./dom.ts";

/**
 * Public landing page (v8). Neon design system replicated element by
 * element at Haki's direction (dark green canvas, type scale, nav,
 * hero, numbered sections, hairline cards, footer), with Sintry's own
 * name, mark, copy and product visuals in each equivalent slot.
 * No Neon text, logo or images.
 */

function scrollToId(id: string): () => void {
  return () => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function navLink(label: string, target: string, className = "lp-nav-link"): HTMLElement {
  const link = h("button", { class: className, type: "button" }, label);
  link.addEventListener("click", scrollToId(target));
  return link;
}

/** Live mini-render of the real dashboard inside a floating window frame. */
function dashboardWindow(): HTMLElement {
  const rows: Array<[string, string, "healthy" | "degraded" | "failing", string, string]> = [
    ["production", "Postgres 16 · every 6 hours", "healthy", "4 min ago", "110 KiB"],
    ["billing", "Postgres 16 · every 15 min", "degraded", "3 hours ago", "13.8 KiB"],
    ["staging", "daily", "failing", "never", "—"],
    ["analytics", "hourly", "healthy", "12 min ago", "48.2 MiB"],
  ];
  const checks = ["Checksum matches", "Size matches", "Restore exited cleanly", "Tables and sequences counted"];
  return h("div", { class: "lp-window-wrap" },
    h("div", { class: "lp-window-glow", "aria-hidden": "true" }),
    h("div", { class: "lp-window", role: "img",
      "aria-label": "Sintry dashboard showing which databases have a verified, restore-tested backup" },
      h("div", { class: "lp-window-bar", "aria-hidden": "true" },
        h("span", { class: "lp-dot lp-dot-r" }), h("span", { class: "lp-dot lp-dot-y" }),
        h("span", { class: "lp-dot lp-dot-g" }),
        h("span", { class: "lp-window-title" }, "sintry — databases")),
      h("div", { class: "lp-window-body", "aria-hidden": "true" },
        h("aside", { class: "lp-mini-side" },
          h("div", { class: "lp-mini-brand" }, mark(18), h("span", {}, "sintry")),
          h("div", { class: "lp-mini-item lp-mini-on" }, icon("database", 14), "Databases"),
          h("div", { class: "lp-mini-item" }, icon("storage", 14), "Storage"),
          h("div", { class: "lp-mini-item" }, icon("bell", 14), "Alerts"),
          h("div", { class: "lp-mini-item" }, icon("settings", 14), "Settings"),
          h("div", { class: "lp-mini-foot" }, "Healthy means restore-tested.")),
        h("div", { class: "lp-mini-main" },
          h("p", { class: "lp-mini-verdict" }, "3 of 4 databases verified. ",
            h("span", { class: "bad" }, "1 failing.")),
          h("p", { class: "lp-mini-sub" },
            "A database only counts as verified when its latest backup restored cleanly in a scratch database."),
          h("div", { class: "lp-mini-ledger" },
            ...rows.map(([name, meta, health, verified, size]) =>
              h("div", { class: "lp-mini-row" },
                h("div", { class: "lp-mini-db" },
                  h("span", { class: "lp-mini-name" }, name),
                  h("span", { class: "lp-mini-meta" }, meta)),
                healthBadge(health),
                h("span", { class: "lp-mini-num" }, verified),
                h("span", { class: "lp-mini-num lp-mini-size" }, size)))),
          h("div", { class: "lp-mini-proof" },
            h("span", { class: "lp-mini-proof-title" }, "Latest verification — production"),
            ...checks.map((check) =>
              h("span", { class: "lp-mini-check" }, icon("check", 13), check)))))));
}

function valueCard(iconName: "check" | "storage" | "bell" | "database", title: string, body: string): HTMLElement {
  return h("article", { class: "lp-value" },
    h("span", { class: "lp-value-icon" }, icon(iconName, 18)),
    h("h3", {}, title, " ", h("span", {}, body)));
}

function featureCard(
  tone: string, eyebrow: string, title: string, body: string, fragment: HTMLElement,
): HTMLElement {
  return h("article", { class: `lp-feature lp-feature-${tone}` },
    h("p", { class: "lp-eyebrow" }, eyebrow),
    h("h3", {}, title),
    h("p", { class: "lp-feature-body" }, body),
    fragment);
}

function monoLines(lines: string[]): HTMLElement {
  return h("div", { class: "lp-fragment lp-fragment-mono" },
    ...lines.map((line) => h("span", {}, line)));
}

function announceBar(): HTMLElement {
  const link = h("button", { class: "lp-announce-link", type: "button" },
    "Every backup restore-tested before it counts as healthy",
    h("span", { class: "lp-announce-arrow", "aria-hidden": "true" }, "→"));
  link.addEventListener("click", scrollToId("verification"));
  return h("div", { class: "lp-announce" }, link);
}

export function landingScreen({ signedIn = false }: { signedIn?: boolean } = {}): HTMLElement {
  // Signed-in visitors can view the landing too; their CTAs go to the app,
  // not back through login.
  const connectHref = signedIn ? "#/connect" : "#/login";
  const heroCta = h("a", { class: "btn btn-primary lp-cta", href: connectHref }, "Connect a database");
  const proofLink = h("button", { class: "btn btn-ghost lp-cta", type: "button" }, "See how verification works");
  proofLink.addEventListener("click", scrollToId("verification"));

  const faq: Array<[string, string]> = [
    ["What does “verified” actually mean?",
      "Every backup is restored into a throwaway scratch database and checked: checksum, size, a clean restore exit, and table and sequence counts. A database only shows as healthy after that proof passes — never on the backup job alone."],
    ["Where do my backups live?",
      "In S3-compatible storage you control — bring your own bucket, or use Sintry-managed storage. Copies are encrypted with AES-256-GCM before they leave the worker, so they stay independent of your database provider."],
    ["Which Postgres hosts work?",
      "Neon, Supabase, and any Postgres 14–17 you can reach with a connection string. Sintry knows the provider gotchas — direct instead of pooled connections for dumps, session mode on Supabase — and warns you in plain words before the first backup."],
    ["What access does Sintry need?",
      "A read-only role is enough; we show you the exact SQL to create one. Connection strings are envelope-encrypted and never shown again after you save them."],
  ];

  return h("div", { class: "landing" },
    h("a", { class: "lp-skip", href: signedIn ? "#/" : "#/login" }, signedIn ? "Skip to dashboard" : "Skip to sign in"),
    announceBar(),
    h("header", { class: "lp-nav-wrap" },
      h("nav", { class: "lp-nav", "aria-label": "Sintry" },
        h("a", { class: "brand lp-brand", href: "#/welcome", "aria-label": "Sintry home" },
          mark(24), h("span", {}, "sintry")),
        h("div", { class: "lp-nav-links" },
          navLink("Product", "product"),
          navLink("Verification", "verification"),
          navLink("Providers", "providers"),
          navLink("FAQ", "faq")),
        h("div", { class: "lp-nav-actions" },
          h("a", { class: "lp-login", href: signedIn ? "#/" : "#/login" }, signedIn ? "Dashboard" : "Log in"),
          h("a", { class: "btn btn-primary btn-small lp-nav-cta", href: connectHref }, signedIn ? "Connect database" : "Start free")))),

    h("main", {},
      h("section", { class: "lp-hero" },
        h("div", { class: "lp-hero-glow", "aria-hidden": "true" }),
        h("div", { class: "lp-hero-inner" },
          h("p", { class: "lp-hero-pill" },
            h("span", { class: "lp-eyebrow-marker", "aria-hidden": "true" }),
            "Verified Postgres backups"),
          h("h1", { class: "lp-headline" }, "Know every copy", h("br"),
            h("span", { class: "lp-accent-word" }, "restores"), "."),
          h("p", { class: "lp-sub" },
            "Sintry backs up your Postgres on a schedule, encrypts every copy into storage you control, and restores each backup to prove it works. Healthy means verified — never assumed."),
          h("div", { class: "lp-hero-actions" }, heroCta, proofLink),
          h("p", { class: "lp-footnote" }, "neon · supabase · any postgres — sign in with an email code, no password"))),

      h("section", { class: "lp-providers-row", "aria-label": "Supported Postgres hosts" },
        h("p", { class: "lp-providers-label" }, "Works where your Postgres already lives"),
        h("div", { class: "lp-providers-names" },
          h("span", {}, "Neon"), h("span", {}, "Supabase"),
          h("span", {}, "Railway"), h("span", {}, "Any Postgres 14–17"))),

      h("section", { class: "lp-showcase", id: "product" },
        dashboardWindow(),
        h("p", { class: "lp-caption" },
          h("b", {}, "The watch floor. "),
          "One verdict, an attention queue, and the evidence behind every green badge.")),

      h("section", { class: "lp-section" },
        h("div", { class: "lp-values" },
          valueCard("check", "Restore-tested.", "Every backup is restored and checked before it counts."),
          valueCard("storage", "Your bucket.", "Copies live in storage you control, independent of your provider."),
          valueCard("database", "Encrypted.", "AES-256-GCM envelope encryption on every copy, keys per backup."),
          valueCard("bell", "Loud when it matters.", "Email and signed webhooks the moment a backup or proof fails."))),

      h("section", { class: "lp-section lp-center", id: "verification" },
        h("span", { class: "lp-ghost-num", "aria-hidden": "true" }, "01"),
        h("p", { class: "lp-eyebrow" }, h("span", { class: "lp-eyebrow-marker", "aria-hidden": "true" }), "Verification"),
        h("h2", { class: "lp-h2" }, "A backup you haven't restored", h("br"), "is a hope, not a backup."),
        h("p", { class: "lp-lede" },
          "Most backup tools tell you a job finished. Sintry tells you the copy works — with the receipts attached to every backup."),
        h("div", { class: "lp-proof-panel" },
          ...[
            ["Checksum", "sha256 of the encrypted object matches the record"],
            ["Size", "stored bytes match what the dump produced"],
            ["Restore", "pg_restore into a scratch database exits cleanly"],
            ["Contents", "tables and sequences counted against the source"],
          ].map(([title, body]) =>
            h("div", { class: "lp-proof-row" },
              h("span", { class: "lp-proof-check" }, icon("check", 15)),
              h("div", {}, h("b", {}, title), h("span", {}, body)),
              h("span", { class: "pill pill-ok" }, "Passed"))))),

      h("section", { class: "lp-section", id: "providers" },
        h("div", { class: "lp-section-head" },
          h("span", { class: "lp-ghost-num", "aria-hidden": "true" }, "02"),
          h("div", {},
            h("p", { class: "lp-eyebrow" }, h("span", { class: "lp-eyebrow-marker", "aria-hidden": "true" }), "Providers & storage"),
            h("h2", { class: "lp-h2 lp-h2-left" }, "Built for where your", h("br"), "Postgres already lives."),
            h("p", { class: "lp-lede lp-lede-left" },
              "Connect in minutes with a connection string. Provider quirks handled, load guards on by default."))),
        h("div", { class: "lp-features" },
          featureCard("lime", "Neon · Supabase · generic", "Connect without the gotchas",
            "Direct connections for dumps, session mode where pooling breaks pg_dump, and a read-only role you can audit. Warnings in plain words before anything runs.",
            monoLines(["GRANT pg_read_all_data TO sintry_reader;", "direct connection — pooler bypassed", "first backup queued"])),
          featureCard("teal", "Bring your own bucket", "Storage you control",
            "Any S3-compatible bucket, write-only credentials, multipart uploads for large databases. Leave your provider without leaving your backups behind.",
            monoLines(["s3://your-bucket/orgs/…/production.dump.gz.enc", "multipart · 13.9 MiB · sha256 recorded"])),
          featureCard("amber", "Alerts · webhooks", "Silence means healthy",
            "Failed backups, overdue schedules, shrinking dumps and broken connections page you by email and signed webhook — with the plain-words error attached.",
            h("div", { class: "lp-fragment" },
              h("span", { class: "pill pill-bad" }, "Failing"),
              h("span", { class: "lp-fragment-text" }, "staging — last verification failed"),
              h("span", { class: "pill pill-ok" }, "Verified"),
              h("span", { class: "lp-fragment-text" }, "production — restored cleanly 4 min ago"))))),

      h("section", { class: "lp-section" },
        h("div", { class: "lp-steps" },
          ...[
            ["01", "Connect.", "Paste a connection string; Sintry checks it and explains anything risky."],
            ["02", "Back up.", "Scheduled dumps from every 15 minutes, with load guards so production never feels it."],
            ["03", "Prove it.", "Each copy is restored and checked. Download or restore to a new database anytime."],
          ].map(([num, title, body]) =>
            h("article", { class: "lp-step" },
              h("span", { class: "lp-step-num" }, num),
              h("h3", {}, title, " ", h("span", {}, body)))))),

      h("section", { class: "lp-section lp-faq", id: "faq" },
        h("span", { class: "lp-ghost-num", "aria-hidden": "true" }, "03"),
        h("p", { class: "lp-eyebrow" }, h("span", { class: "lp-eyebrow-marker", "aria-hidden": "true" }), "Questions"),
        h("h2", { class: "lp-h2" }, "Before you connect", h("br"), "a production database."),
        h("div", { class: "lp-faq-list" },
          ...faq.map(([question, answer]) =>
            h("details", { class: "lp-faq-item" },
              h("summary", {}, question),
              h("p", {}, answer))))),

      h("section", { class: "lp-final" },
        h("div", { class: "lp-final-glow", "aria-hidden": "true" }),
        h("div", { class: "lp-final-inner" },
          mark(54),
          h("h2", { class: "lp-headline lp-headline-final" }, "Stop hoping.", h("br"), "Start knowing."),
          h("p", { class: "lp-sub" }, "Connect a database and watch the first backup prove itself."),
          h("a", { class: "btn btn-primary lp-cta", href: connectHref }, "Connect a database"),
          h("p", { class: "lp-footnote" }, "email code sign-in · read-only role · your bucket")))),

    h("footer", { class: "lp-footer" },
      h("div", { class: "lp-footer-grid" },
        h("div", { class: "lp-footer-brand" },
          h("a", { class: "brand", href: "#/welcome", "aria-label": "Sintry home" },
            mark(22), h("span", {}, "sintry")),
          h("p", {}, "Verified Postgres backups, in storage you control.")),
        h("nav", { class: "lp-footer-col", "aria-label": "Product" },
          h("h3", {}, "Product"),
          navLink("Verification", "verification", "lp-footer-link"),
          navLink("Providers", "providers", "lp-footer-link"),
          navLink("FAQ", "faq", "lp-footer-link")),
        h("nav", { class: "lp-footer-col", "aria-label": "App" },
          h("h3", {}, "App"),
          h("a", { href: signedIn ? "#/" : "#/login" }, signedIn ? "Dashboard" : "Log in"),
          h("a", { href: connectHref }, "Connect a database"))),
      h("div", { class: "lp-footer-base" },
        h("p", {}, "Healthy means restore-tested — never assumed."),
        h("p", { class: "mono" }, "postgres 14–17 · aes-256-gcm · s3-compatible"))));
}
