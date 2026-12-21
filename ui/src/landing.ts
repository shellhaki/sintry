import { h, healthBadge, icon, mark } from "./dom.ts";
import { themeToggle } from "./theme.ts";

/**
 * Public landing (v12). Structure/style mapped slot-for-slot from the
 * Supabase.com landing as measured live 2026-12-21 (light theme,
 * #fdfdfd canvas, hairline cards r16, bright-green primary #3ecf8e,
 * two-tone 46px hero, bento, logo band, tabbed showcase, code window,
 * examples, stories, community wall, open source, final CTA, rich
 * footer) — every slot filled with Sintry's own copy, mark and plain
 * CSS/SVG visuals. No generated imagery, no fabricated testimonials,
 * metrics or star counts. Dashboard stays dark Studio.
 */

const REPO = "https://github.com/shellhaki/sintry";
const reducedMotion = () =>
  typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

function scrollToId(id: string): () => void {
  return () => document.getElementById(id)?.scrollIntoView({
    behavior: reducedMotion() ? "auto" : "smooth", block: "start",
  });
}
function navLink(label: string, target: string, className = "sb-nav-link"): HTMLElement {
  const link = h("button", { class: className, type: "button" }, label);
  link.addEventListener("click", scrollToId(target));
  return link;
}
function observe(root: HTMLElement): void {
  const targets = root.querySelectorAll<HTMLElement>(".rv");
  if (typeof IntersectionObserver === "undefined" || reducedMotion()) {
    targets.forEach((el) => el.classList.add("in"));
    return;
  }
  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        entry.target.classList.add("in");
        io.unobserve(entry.target);
      }
    }
  }, { threshold: 0.12 });
  targets.forEach((el) => io.observe(el));
}
const twoTone = (dark: string, green: string) =>
  h("span", {}, dark, h("br"), h("span", { class: "sb-green" }, green));

/* ---------------- bento visuals (plain, light) ---------------- */
function pipelineVisual(): HTMLElement {
  const stages: Array<[string, string]> = [
    ["Dump", "read-only role"], ["Encrypt", "AES-256-GCM"],
    ["Restore", "scratch database"], ["Proof", "checksum · counts"],
  ];
  return h("div", { class: "sb-pipe", "aria-hidden": "true" },
    ...stages.map(([title, sub], i) => h("div", { class: "sb-pipe-stage" },
      h("span", { class: "sb-pipe-node" }, icon("check", 13)),
      h("b", {}, title), h("span", {}, sub),
      i < stages.length - 1 ? h("i", { class: "sb-pipe-line" }) : null)));
}
function envelopeVisual(): HTMLElement {
  return h("div", { class: "sb-env", "aria-hidden": "true" },
    h("div", { class: "sb-env-row" }, h("span", { class: "sb-tag" }, "master key"), h("code", {}, "wraps ↓")),
    h("div", { class: "sb-env-row" }, h("span", { class: "sb-tag" }, "per-backup key"), h("code", {}, "encrypts ↓")),
    h("div", { class: "sb-env-row sb-env-obj" }, h("code", {}, "…/production.dump.gz.enc"), h("span", { class: "sb-pill-ok" }, "sha256 recorded")));
}
function alertVisual(): HTMLElement {
  return h("div", { class: "sb-alert-visual", "aria-hidden": "true" },
    h("div", { class: "sb-alert-head" }, h("span", { class: "sb-pill-bad" }, "Failing"), h("code", {}, "19:14")),
    h("p", { class: "sb-alert-title" }, "staging: last verification failed"),
    h("p", { class: "sb-alert-body" }, "Last verified copy is from 09:02. Open the proof to see what broke."));
}
function bucketVisual(): HTMLElement {
  const rows: Array<[string, string]> = [
    ["production/19:14.dump.gz.enc", "110 KiB"],
    ["billing/19:00.dump.gz.enc", "13.8 KiB"],
    ["analytics/18:58.dump.gz.enc", "48.2 MiB"],
  ];
  return h("div", { class: "sb-bucket", "aria-hidden": "true" },
    h("div", { class: "sb-bucket-head" }, icon("storage", 14), h("code", {}, "s3://your-bucket"),
      h("span", { class: "sb-pill-ok" }, "write test passed")),
    ...rows.map(([name, size]) => h("div", { class: "sb-bucket-row" },
      h("code", {}, name), h("span", {}, size))));
}
function retentionVisual(): HTMLElement {
  const tiers: Array<[string, string, number]> = [
    ["24h", "every backup", 100], ["7d", "daily", 76], ["4w", "weekly", 52], ["6m", "monthly", 30],
  ];
  return h("div", { class: "sb-retention", "aria-hidden": "true" },
    ...tiers.map(([span, label, w]) => h("div", { class: "sb-ret-row" },
      h("code", {}, span),
      h("span", { class: "sb-ret-track" }, h("i", { style: `width:${w}%` })),
      h("span", {}, label))));
}
function providersVisual(): HTMLElement {
  const rows: Array<[string, string, boolean]> = [
    ["Neon direct host", "ready to dump", true],
    ["-pooler host", "blocked", false],
    ["Supabase :6543", "warned", false],
    ["Railway proxy", "checked", true],
  ];
  return h("div", { class: "sb-prov-visual", "aria-hidden": "true" },
    ...rows.map(([name, state, ok]) => h("div", { class: "sb-prov-row" },
      h("code", {}, name),
      h("span", { class: ok ? "sb-pill-ok" : "sb-pill-bad" }, state))));
}
function webhookVisual(): HTMLElement {
  return h("pre", { class: "sb-mini-code", "aria-hidden": "true" },
    "{\n  \"event\": \"backup.verification_failed\",\n  \"database\": \"staging\",\n  \"signature\": \"hmac-sha256=9f2c…\"\n}");
}

interface BentoCard {
  span: number; iconName: Parameters<typeof icon>[0]; title: string;
  bold: string; rest: string; visual: HTMLElement; bullets?: string[];
}
function bentoCard(card: BentoCard): HTMLElement {
  return h("article", { class: `sb-card sb-span-${card.span} rv` },
    h("div", { class: "sb-card-head" }, icon(card.iconName, 18), h("h3", {}, card.title)),
    h("p", { class: "sb-card-desc" }, h("b", {}, card.bold), ` ${card.rest}`),
    card.bullets
      ? h("ul", { class: "sb-checks" },
          ...card.bullets.map((b) => h("li", {}, icon("check", 14), b)))
      : null,
    h("div", { class: "sb-card-visual" }, card.visual));
}

/* ---------------- dashboard showcase (dark mock in light frame) ---------------- */
function dashboardMock(tab: string): HTMLElement {
  const rows: Array<[string, string, "healthy" | "degraded" | "failing", string, string]> = [
    ["production", "Postgres 16 · every 6 hours", "healthy", "4 min ago", "110 KiB"],
    ["billing", "Postgres 16 · every 15 min", "degraded", "3 hours ago", "13.8 KiB"],
    ["staging", "daily", "failing", "never", "—"],
    ["analytics", "hourly", "healthy", "12 min ago", "48.2 MiB"],
  ];
  const main = tab === "Verification"
    ? h("div", { class: "sb-mock-main" },
        h("p", { class: "sb-mock-verdict" }, "Latest proof — production"),
        h("p", { class: "sb-mock-sub" }, "Restored into a scratch database, then counted. Exit 0 in 2.6s."),
        h("div", { class: "sb-mock-proof" },
          ...["Checksum matches", "Size matches", "Restore exited cleanly", "42 tables · 128,400 rows"]
            .map((c) => h("span", { class: "sb-mock-check" }, icon("check", 13), c))))
    : tab === "Databases"
      ? h("div", { class: "sb-mock-main" },
          h("p", { class: "sb-mock-verdict" }, "Databases"),
          h("div", { class: "sb-mock-ledger" },
            ...rows.map(([name, meta, health, verified, size]) =>
              h("div", { class: "sb-mock-row" },
                h("div", { class: "sb-mock-db" },
                  h("span", { class: "sb-mock-name" }, name),
                  h("span", { class: "sb-mock-meta" }, meta)),
                healthBadge(health),
                h("span", { class: "sb-mock-num" }, verified),
                h("span", { class: "sb-mock-num" }, size)))))
      : h("div", { class: "sb-mock-main" },
          h("p", { class: "sb-mock-verdict" }, "3 of 4 databases verified. ",
            h("span", { class: "bad" }, "1 failing.")),
          h("p", { class: "sb-mock-sub" },
            "A database only counts as verified when its latest backup restored cleanly."),
          h("div", { class: "sb-mock-stats" },
            ...([["Verified", "3 / 4"], ["Last proof", "4 min ago"],
                 ["Backup storage", "48.3 MiB"], ["Open alerts", "1"]] as Array<[string, string]>)
              .map(([label, value]) => h("div", { class: "sb-mock-stat" },
                h("span", {}, label), h("b", {}, value)))));
  return h("div", { class: "sb-mock", role: "img",
    "aria-label": `Sintry dashboard ${tab} view showing verified, restore-tested backups` },
    h("div", { class: "sb-mock-bar", "aria-hidden": "true" },
      h("span", { class: "sb-dot sb-dot-r" }), h("span", { class: "sb-dot sb-dot-y" }),
      h("span", { class: "sb-dot sb-dot-g" }),
      h("span", { class: "sb-mock-title" }, `sintry — ${tab.toLowerCase()}`),
      h("span", { class: "sb-mock-live" }, h("span", { class: "sb-live-dot" }), "watching")),
    h("div", { class: "sb-mock-body", "aria-hidden": "true" },
      h("aside", { class: "sb-mock-side" },
        h("div", { class: "sb-mock-brand" }, mark(18), h("span", {}, "sintry")),
        ...["Overview", "Databases", "Storage", "Alerts", "Settings"].map((label) =>
          h("div", { class: `sb-mock-item${label === tab ? " sb-mock-on" : ""}` }, label)),
        h("div", { class: "sb-mock-foot" }, "Healthy means restore-tested.")),
      main));
}

function showcase(): HTMLElement {
  const tabs = ["Overview", "Databases", "Verification"];
  const frame = h("div", { class: "sb-showcase-frame" }, dashboardMock("Overview"));
  const buttons = tabs.map((tab, i) => {
    const btn = h("button", { type: "button", class: "sb-pill-tab",
      role: "tab", "aria-selected": String(i === 0) }, tab) as HTMLButtonElement;
    btn.addEventListener("click", () => {
      buttons.forEach((b) => b.setAttribute("aria-selected", String(b === btn)));
      frame.replaceChildren(dashboardMock(tab));
    });
    return btn;
  });
  return h("div", {},
    h("div", { class: "sb-pill-tabs", role: "tablist", "aria-label": "Dashboard views" }, ...buttons),
    frame);
}

/* ---------------- code window with provider tabs ---------------- */
const CODE_TABS: Array<{ label: string; lines: string[]; note: string }> = [
  { label: "Neon", note: "Direct host only — Sintry blocks -pooler before the first dump.",
    lines: ["CREATE ROLE sintry_reader LOGIN PASSWORD '••••••••';",
      "GRANT pg_read_all_data TO sintry_reader;",
      "-- then paste the direct connection string:",
      "postgres://sintry_reader:••••@ep-cool-river.eu-central-1.aws.neon.tech/production?sslmode=require"] },
  { label: "Supabase", note: "Direct or session mode (5432). Transaction pooling on 6543 is warned.",
    lines: ["CREATE ROLE sintry_reader LOGIN PASSWORD '••••••••';",
      "GRANT pg_read_all_data TO sintry_reader;",
      "-- direct connection string from project settings:",
      "postgres://sintry_reader:••••@db.yourproject.supabase.co:5432/postgres?sslmode=require"] },
  { label: "Railway", note: "TCP proxy endpoints are checked before anything is scheduled.",
    lines: ["CREATE ROLE sintry_reader LOGIN PASSWORD '••••••••';",
      "GRANT pg_read_all_data TO sintry_reader;",
      "-- public TCP proxy connection string:",
      "postgres://sintry_reader:••••@proxy.rlwy.net:12345/railway?sslmode=require"] },
  { label: "Any Postgres", note: "Postgres 14–17, TLS required, read-only role is enough.",
    lines: ["CREATE ROLE sintry_reader LOGIN PASSWORD '••••••••';",
      "GRANT pg_read_all_data TO sintry_reader;",
      "-- any reachable host:",
      "postgres://sintry_reader:••••@db.example.com:5432/production?sslmode=require"] },
];
function codeWindow(): HTMLElement {
  const body = h("pre", { class: "sb-code-body" });
  const note = h("p", { class: "sb-code-note" });
  const draw = (index: number) => {
    const tab = CODE_TABS[index]!;
    body.replaceChildren(...tab.lines.map((line) =>
      h("span", { class: line.startsWith("--") ? "sb-tk-com" : line.startsWith("postgres://") ? "sb-tk-url" : "" },
        line, "\n")));
    note.textContent = tab.note;
  };
  const buttons = CODE_TABS.map((tab, i) => {
    const btn = h("button", { type: "button", class: "sb-code-tab", role: "tab",
      "aria-selected": String(i === 0) }, tab.label) as HTMLButtonElement;
    btn.addEventListener("click", () => {
      buttons.forEach((b) => b.setAttribute("aria-selected", String(b === btn)));
      draw(i);
    });
    return btn;
  });
  draw(0);
  const docs = h("button", { type: "button", class: "sb-docs-pill" }, "Read the setup guide", icon("arrow", 13));
  docs.addEventListener("click", scrollToId("examples"));
  return h("div", { class: "sb-code-window" },
    h("div", { class: "sb-code-tabs", role: "tablist", "aria-label": "Provider connection examples" }, ...buttons),
    body,
    h("div", { class: "sb-code-foot" }, note, docs));
}

/* ---------------- dot-matrix eye (open source) ---------------- */
function dotEye(): HTMLElement {
  const rings: Array<[number, number, number]> = [ // radius, gapStartDeg, gapEndDeg
    [106, 205, 262], [80, 20, 66], [52, 150, 205],
  ];
  const dots: SVGElement[] = [];
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 256 256");
  svg.setAttribute("class", "sb-dot-eye");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "The Sintry eye drawn in green dots");
  for (const [r, gapA, gapB] of rings) {
    const count = Math.round((2 * Math.PI * r) / 13);
    for (let i = 0; i < count; i++) {
      const deg = (i / count) * 360;
      if (deg > gapA && deg < gapB) continue;
      const rad = (deg * Math.PI) / 180;
      const c = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      c.setAttribute("cx", String(128 + r * Math.cos(rad)));
      c.setAttribute("cy", String(128 + r * Math.sin(rad)));
      c.setAttribute("r", "3.4");
      c.setAttribute("fill", "#3ecf8e");
      dots.push(c);
    }
  }
  const center = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  center.setAttribute("cx", "128"); center.setAttribute("cy", "128");
  center.setAttribute("r", "10"); center.setAttribute("fill", "#3ecf8e");
  svg.append(...dots, center);
  return h("div", { class: "sb-dot-eye-wrap rv" }, svg);
}

export function landingScreen({ signedIn = false, onConnect }: { signedIn?: boolean; onConnect?: () => void } = {}): HTMLElement {
  const primary = (label: string, className = "sb-btn sb-btn-primary"): HTMLElement => {
    if (signedIn && onConnect) {
      const btn = h("button", { class: className, type: "button" }, label);
      btn.addEventListener("click", onConnect);
      return btn;
    }
    return h("a", { class: className, href: "#/login" }, label);
  };
  const secondary = (label: string, target: string) => {
    const btn = h("button", { class: "sb-btn sb-btn-secondary", type: "button" }, label);
    btn.addEventListener("click", scrollToId(target));
    return btn;
  };

  const bento: BentoCard[] = [
    { span: 6, iconName: "shield", title: "Verification",
      bold: "Restore-tested, every copy.",
      rest: "Each backup is restored into a scratch database and counted before it counts as healthy.",
      visual: pipelineVisual(),
      bullets: ["Checksum and size match", "Restore exits cleanly", "Tables and sequences counted"] },
    { span: 3, iconName: "key", title: "Encryption",
      bold: "AES-256-GCM envelope.",
      rest: "A fresh data key per backup, wrapped by a master key that never touches your bucket.",
      visual: envelopeVisual() },
    { span: 3, iconName: "bell", title: "Alerts",
      bold: "Loud when it matters.",
      rest: "Email and signed webhooks the moment a backup or a proof fails — plain words, not status codes.",
      visual: alertVisual() },
    { span: 3, iconName: "storage", title: "Your bucket",
      bold: "Bring your own storage.",
      rest: "Any S3-compatible bucket, or Sintry-managed. Copies stay independent of your provider.",
      visual: bucketVisual() },
    { span: 3, iconName: "layers", title: "Retention",
      bold: "The rings are the policy.",
      rest: "Every backup for 24 hours, then daily, weekly and monthly anchors. The newest verified copy is never deleted.",
      visual: retentionVisual() },
    { span: 3, iconName: "database", title: "Providers",
      bold: "Gotchas handled.",
      rest: "Pooler hosts, session mode, TCP proxies — checked and explained before the first dump.",
      visual: providersVisual() },
    { span: 3, iconName: "zap", title: "Webhooks",
      bold: "Signed and retried.",
      rest: "HMAC-signed events for failures and recoveries, ready for your pager or your chat.",
      visual: webhookVisual() },
  ];

  const examples: Array<[string, string, string, boolean]> = [
    ["Neon, without the pooler trap",
      "Direct connection string, read-only role, first proof in minutes. Sintry spots -pooler hosts and stops you before a broken schedule exists.",
      "Neon guide", true],
    ["Supabase, session mode done right",
      "Direct or session-mode pooler on 5432 — and a clear note that Storage files are not part of a database backup.",
      "Supabase guide", true],
    ["Railway TCP proxy", "Proxy endpoints checked, TLS required, dump load-guarded.", "Railway guide", false],
    ["Any Postgres 14–17", "One connection string and a read-only role. No agent to install.", "Generic guide", false],
    ["Bring your own bucket", "S3-compatible storage with write-only credentials and a write test.", "Storage guide", false],
    ["Restore to a new database", "Download the encrypted copy, or restore it somewhere brand-new.", "Restore guide", false],
  ];

  const useCases: Array<[string, string, string]> = [
    ["Indie on Neon", "One production database, no ops team",
      "You ship from a single Neon database and your provider backup is a checkbox you have never tested. Sintry watches it hourly, keeps copies in your own bucket, and pages you only when a restore proof actually fails."],
    ["SaaS on Supabase", "Customer data you cannot afford to lose",
      "Your Supabase database holds other people's businesses. Independent, encrypted, restore-tested copies mean a provider incident — or a fat-fingered migration — is an inconvenience, not an obituary."],
    ["Agency with many clients", "Twenty databases, one verdict each",
      "Every client database gets the same honest signal: verified, needs attention, or failing, with the evidence attached. No spreadsheet of backup jobs nobody reads."],
    ["Migrating providers", "Leave without leaving backups behind",
      "Copies live in storage you control, encrypted with keys per backup. Moving from Neon to Railway (or anywhere) starts from a copy you already know restores."],
  ];

  const principles: Array<[string, string]> = [
    ["Healthy means restore-tested", "Never assumed from a green job tick."],
    ["Your bucket, your keys, your exit", "Downloadable and restorable without us."],
    ["Read-only by design", "A pg_read_all_data role is all Sintry needs."],
    ["Plain-words errors", "What broke, what still works, what to do next."],
    ["No snapshot lock-in", "Standard pg_dump format, encrypted, in your storage."],
    ["Silence means healthy", "Noise only when a proof fails."],
    ["Open source", "Read the worker that handles your backups."],
    ["Proof attached", "Checksum, restore exit and counts on every copy."],
  ];

  const footerCols: Array<[string, Array<[string, string]>]> = [
    ["Product", [["Verification", "product"], ["Encryption", "product"], ["Alerts", "product"], ["Retention", "product"], ["Pricing", "cta"]]],
    ["Solutions", [["Neon", "examples"], ["Supabase", "examples"], ["Railway", "examples"], ["Any Postgres", "examples"], ["Agencies", "stories"]]],
    ["Resources", [["Setup guides", "examples"], ["Use cases", "stories"], ["Principles", "community"], ["FAQ", "faq"], ["Open source", "opensource"]]],
    ["Developers", [["Connection examples", "code"], ["Webhooks", "product"], ["GitHub", "opensource"], ["Dashboard", "showcase"]]],
    ["Community", [["GitHub issues", "opensource"], ["Principles", "community"], ["Changelog", "opensource"]]],
    ["Company", [["About", "opensource"], ["Security", "security"], ["Sign in", "cta"], ["Connect a database", "cta"]]],
  ];

  const newsletterMsg = h("p", { class: "sb-news-msg", role: "status" });
  const newsletter = h("form", { class: "sb-news" },
    h("label", { class: "sr-only", for: "sb-news-email" }, "Email for Sintry updates"),
    h("input", { id: "sb-news-email", type: "email", placeholder: "you@company.com",
      autocomplete: "email" }),
    h("button", { type: "submit", class: "sb-btn sb-btn-primary sb-btn-nav" }, "Subscribe"));
  newsletter.addEventListener("submit", (event) => {
    event.preventDefault();
    newsletterMsg.textContent =
      "No newsletter yet — follow along on GitHub instead. We would rather prove backups than send mail.";
  });

  const announce = h("button", { class: "sb-announce-link", type: "button" },
    "Every backup is restore-tested before it counts. ",
    h("span", { class: "sb-announce-cta" }, "See how verification works"));
  announce.addEventListener("click", scrollToId("product"));

  const root = h("div", { class: "landing sb" },
    h("a", { class: "sb-skip", href: signedIn ? "#/" : "#/login" },
      signedIn ? "Skip to dashboard" : "Skip to sign in"),
    h("div", { class: "sb-announce" }, announce),
    h("header", { class: "sb-nav-wrap" },
      h("nav", { class: "sb-nav", "aria-label": "Sintry" },
        h("a", { class: "sb-brand", href: "#/welcome", "aria-label": "Sintry home" },
          mark(24), h("span", {}, "sintry")),
        h("div", { class: "sb-nav-links" },
          navLink("Product", "product"),
          navLink("Developers", "code"),
          navLink("Pricing", "cta"),
          navLink("Docs", "examples"),
          navLink("Blog", "community")),
        h("div", { class: "sb-nav-actions" },
          themeToggle("sb-theme-toggle"),
          h("a", { class: "sb-github", href: REPO, target: "_blank", rel: "noreferrer",
            "aria-label": "Sintry on GitHub" }, icon("code", 16), h("span", {}, "GitHub")),
          signedIn
            ? h("a", { class: "sb-btn sb-btn-ghost sb-btn-nav", href: "#/" }, "Dashboard")
            : h("a", { class: "sb-btn sb-btn-ghost sb-btn-nav", href: "#/login" }, "Sign in"),
          primary("Connect a database", "sb-btn sb-btn-primary sb-btn-nav")))),

    h("main", {},
      /* hero */
      h("section", { class: "sb-hero" },
        h("div", { class: "sb-hero-rings", "aria-hidden": "true" }),
        h("div", { class: "sb-container sb-hero-grid" },
          h("h1", { class: "sb-h1" }, twoTone("Back up in minutes.", "Restore with proof.")),
          h("div", { class: "sb-hero-side" },
            h("p", { class: "sb-hero-sub" },
              "Sintry is the verified-backup suite for Postgres: scheduled dumps, ",
              h("b", {}, "AES-256-GCM encryption"), ", ",
              h("b", {}, "restore-tested verification"), ", ",
              h("b", {}, "your own bucket"), ", ",
              h("b", {}, "retention rings"), " and ",
              h("b", {}, "loud alerts"),
              " — for Neon, Supabase, Railway and any Postgres 14–17."),
            h("div", { class: "sb-hero-actions" },
              primary("Connect a database"),
              secondary("See how verification works", "product")))),
        h("div", { class: "sb-container" },
          h("div", { class: "sb-proof-ticker rv", role: "list",
              "aria-label": "Example verification proofs" },
            ...([
              ["production", "verified 4 min ago", "sha256 9f2c…a41b", true],
              ["billing", "verified 19 min ago", "128,400 rows counted", true],
              ["analytics", "verified 1 hour ago", "restore exited cleanly", true],
              ["staging", "proof failed — paged", "last good copy 09:02", false],
            ] as Array<[string, string, string, boolean]>).map(([db, state, proof, ok]) =>
              h("div", { class: "sb-ticker-item", role: "listitem" },
                h("span", { class: ok ? "sb-ticker-dot sb-ticker-ok" : "sb-ticker-dot sb-ticker-bad",
                  "aria-hidden": "true" }),
                h("span", { class: "sb-ticker-db" }, db),
                h("span", { class: "sb-ticker-state" }, state),
                h("code", { class: "sb-ticker-proof" }, proof)))))),

      /* product bento */
      h("section", { class: "sb-section", id: "product" },
        h("div", { class: "sb-container" },
          h("div", { class: "sb-bento" }, ...bento.map(bentoCard)),
          h("p", { class: "sb-closing rv" },
            "A backup you have not restored is a hope. ",
            h("span", { class: "sb-muted" }, "Sintry turns every copy into proof.")))),

      /* logo strip */
      h("section", { class: "sb-section sb-logos-section", "aria-label": "Supported Postgres hosts" },
        h("div", { class: "sb-container" },
          h("p", { class: "sb-logos-label" }, "Works with the Postgres you already run"),
          h("div", { class: "sb-logo-band" },
            ...([["neon", "Neon"], ["supabase", "Supabase"], ["railway", "Railway"],
                 ["postgresql", "PostgreSQL 14–17"]] as Array<[string, string]>)
              .map(([file, name]) => h("span", { class: "sb-logo-cell" },
                h("img", { src: `/assets/${file}.svg`, alt: "", "aria-hidden": "true" }), name)),
            h("span", { class: "sb-logo-cell" }, icon("storage", 20), "S3-compatible"),
            h("span", { class: "sb-logo-cell" }, icon("globe", 20), "Any host")))),

      /* dashboard showcase */
      h("section", { class: "sb-section", id: "showcase" },
        h("div", { class: "sb-container" },
          h("h2", { class: "sb-h3 rv" }, twoTone("One verdict per database.", "Evidence attached.")),
          h("p", { class: "sb-lede rv" },
            "Overview, databases and verification proof — the same honest signal everywhere, never a green tick without a restore behind it."),
          showcase())),

      /* code */
      h("section", { class: "sb-section", id: "code" },
        h("div", { class: "sb-container sb-code-grid" },
          h("div", { class: "rv" },
            h("h2", { class: "sb-h3" }, twoTone("Connect with one", "connection string.")),
            h("p", { class: "sb-lede" },
              "Create a read-only role, paste the string, and Sintry checks the provider gotchas before the first dump. No agent, no snapshot lock-in."),
            h("div", { class: "sb-hero-actions" }, primary("Connect a database"))),
          codeWindow())),

      /* examples */
      h("section", { class: "sb-section", id: "examples" },
        h("div", { class: "sb-container" },
          h("div", { class: "sb-section-head rv" },
            h("h2", { class: "sb-h3" }, twoTone("Start from your stack.", "Guides for every host.")),
            h("a", { class: "sb-text-link", href: REPO, target: "_blank", rel: "noreferrer" },
              "Browse the source", icon("arrow", 14))),
          h("div", { class: "sb-examples" },
            ...examples.map(([title, body, tag, large], i) =>
              h("article", { class: `sb-example rv${large ? " sb-example-lg" : ""}`,
                style: `--d:${i * 70}ms` },
                h("span", { class: "sb-tag" }, tag),
                h("h3", {}, title),
                h("p", {}, body),
                h("button", { class: "sb-text-link", type: "button",
                  "aria-label": `Open the ${tag}` }, "Read the guide", icon("arrow", 13))))))),

      /* use cases (honest stories slot) */
      h("section", { class: "sb-section", id: "stories" },
        h("div", { class: "sb-container" },
          h("h2", { class: "sb-h3 rv" }, twoTone("Built for teams", "who test restores.")),
          h("p", { class: "sb-lede rv" },
            "No borrowed logos, no invented quotes — the situations Sintry is built for, stated plainly."),
          h("div", { class: "sb-usecases rv" },
            ...useCases.map(([title, sub, body], i) =>
              h("details", { class: "sb-usecase", ...(i === 0 ? { open: true } : {}) },
                h("summary", {},
                  h("span", { class: "sb-usecase-title" }, title),
                  h("span", { class: "sb-usecase-sub" }, sub),
                  icon("chevron", 16)),
                h("p", {}, body)))))),

      /* community / principles wall */
      h("section", { class: "sb-section sb-center", id: "community" },
        h("div", { class: "sb-container" },
          h("h2", { class: "sb-h3 rv" }, twoTone("Principles you can", "hold us to.")),
          h("p", { class: "sb-lede sb-lede-center rv" },
            "Sintry is young and open. These are the promises the product is built around — check them against the code."),
          h("div", { class: "sb-hero-actions sb-actions-center rv" },
            h("a", { class: "sb-btn sb-btn-secondary", href: REPO, target: "_blank", rel: "noreferrer" },
              "Join us on GitHub")),
          h("div", { class: "sb-wall" },
            ...principles.map(([title, body], i) =>
              h("article", { class: "sb-wall-card rv", style: `--d:${(i % 4) * 90}ms` },
                mark(20), h("h3", {}, title), h("p", {}, body)))))),

      /* open source */
      h("section", { class: "sb-section", id: "opensource" },
        h("div", { class: "sb-container sb-oss-grid" },
          h("div", { class: "rv" },
            h("h2", { class: "sb-h2" }, twoTone("Open source,", "all the way down.")),
            h("p", { class: "sb-lede" },
              "The worker that dumps, encrypts and restore-tests your backups is public. Read it, run it, or just verify that healthy really means what we say it means."),
            h("div", { class: "sb-hero-actions" },
              h("a", { class: "sb-btn sb-btn-primary", href: REPO, target: "_blank", rel: "noreferrer" },
                icon("code", 15), "shellhaki/sintry on GitHub"))),
          dotEye())),

      /* faq (kept, compact) */
      h("section", { class: "sb-section", id: "faq" },
        h("div", { class: "sb-container sb-faq-wrap" },
          h("h2", { class: "sb-h3 rv" }, "Questions."),
          h("div", { class: "sb-usecases rv" },
            ...([
              ["What does “verified” actually mean?",
                "Every backup is restored into a throwaway scratch database and checked: checksum, size, a clean restore exit, and table and sequence counts. A database only shows as healthy after that proof passes."],
              ["Where do my backups live?",
                "In S3-compatible storage you control — bring your own bucket, or use Sintry-managed storage. Copies are encrypted with AES-256-GCM before they leave the worker."],
              ["Which Postgres hosts work?",
                "Neon, Supabase, Railway, and any Postgres 14–17 reachable with a connection string. Provider gotchas are checked in plain words before the first backup."],
              ["What access does Sintry need?",
                "A read-only role is enough; the exact SQL is above. Connection strings are envelope-encrypted and never shown again after you save them."],
            ] as Array<[string, string]>).map(([q, a]) =>
              h("details", { class: "sb-usecase" },
                h("summary", {}, h("span", { class: "sb-usecase-title" }, q), icon("chevron", 16)),
                h("p", {}, a)))))),

      /* final CTA */
      h("section", { class: "sb-final", id: "cta" },
        h("div", { class: "sb-container sb-center" },
          h("h2", { class: "sb-h2 rv" }, twoTone("Stop hoping.", "Start knowing.")),
          h("p", { class: "sb-lede sb-lede-center rv" },
            "Connect a database and watch the first backup prove itself."),
          h("div", { class: "sb-hero-actions sb-actions-center rv" },
            primary("Connect a database"),
            secondary("See how verification works", "product"))))),

    /* footer */
    h("footer", { class: "sb-footer" },
      h("div", { class: "sb-container" },
        h("div", { class: "sb-security", id: "security" },
          h("div", { class: "sb-security-copy" },
            h("h2", {}, "Encrypted. Verified. Yours."),
            h("p", {}, "AES-256-GCM on every copy, a restore proof behind every green badge, and storage you control from day one.")),
          h("div", { class: "sb-badges" },
            ...([["shield", "AES-256-GCM"], ["check", "Restore-tested"],
                 ["storage", "BYO bucket"], ["key", "Per-backup keys"]] as Array<[Parameters<typeof icon>[0], string]>)
              .map(([ic, label]) => h("span", { class: "sb-badge" }, icon(ic, 16), label)))),
        h("div", { class: "sb-footer-grid" },
          h("div", { class: "sb-footer-brand" },
            h("a", { class: "sb-brand", href: "#/welcome", "aria-label": "Sintry home" },
              mark(24), h("span", {}, "sintry")),
            h("p", {}, "Verified Postgres backups, in storage you control."),
            h("div", { class: "sb-socials" },
              h("a", { href: REPO, target: "_blank", rel: "noreferrer", "aria-label": "Sintry on GitHub" },
                icon("code", 17)),
              h("a", { href: "#/welcome", "aria-label": "Sintry landing" }, icon("globe", 17))),
            newsletter, newsletterMsg),
          ...footerCols.map(([title, links]) =>
            h("nav", { class: "sb-footer-col", "aria-label": title },
              h("h3", {}, title),
              ...links.map(([label, target]) => navLink(label, target, "sb-footer-link"))))),
        h("div", { class: "sb-footer-base" },
          h("p", {}, "© 2026 Sintry. Healthy means restore-tested — never assumed."),
          h("p", { class: "sb-theme-note" }, icon("check", 14), " Light and dark, your call")))),
  );

  // Example guide buttons scroll to the code examples for that stack.
  root.querySelectorAll<HTMLElement>(".sb-example .sb-text-link")
    .forEach((btn) => btn.addEventListener("click", scrollToId("code")));
  requestAnimationFrame(() => observe(root));
  return root;
}
