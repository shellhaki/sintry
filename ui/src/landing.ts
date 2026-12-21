import { h, healthBadge, icon, mark } from "./dom.ts";

/**
 * Public landing page (v9). Neon color scheme + hero kept (Haki liked
 * them); every section below the hero is a living product visual —
 * animated verification pipeline with tabbed proof, interactive
 * provider connection toggle, encryption-envelope diagram, retention
 * rings, alert mocks, code steps, comparison. Sintry copy/assets own.
 * CSS/SVG/JS only; motion pauses offscreen, reduced-motion safe.
 */

const reducedMotion = () =>
  typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

function scrollToId(id: string): () => void {
  return () => document.getElementById(id)?.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
}

function navLink(label: string, target: string, className = "lp-nav-link"): HTMLElement {
  const link = h("button", { class: className, type: "button" }, label);
  link.addEventListener("click", scrollToId(target));
  return link;
}

/** Reveal-on-scroll + pause animations offscreen. */
function observe(root: HTMLElement): void {
  const targets = root.querySelectorAll<HTMLElement>(".rv, .anim-scope");
  if (typeof IntersectionObserver === "undefined" || reducedMotion()) {
    targets.forEach((el) => el.classList.add("in", "anim-on"));
    root.querySelectorAll<HTMLElement>("[data-count]").forEach((el) => {
      el.textContent = el.dataset.count ?? el.textContent;
    });
    return;
  }
  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const el = entry.target as HTMLElement;
      if (entry.isIntersecting) {
        el.classList.add("in", "anim-on");
        el.querySelectorAll<HTMLElement>("[data-count]").forEach(countUp);
        if (el.dataset.count) countUp(el);
      } else {
        el.classList.remove("anim-on");
      }
    }
  }, { threshold: 0.18 });
  targets.forEach((el) => io.observe(el));
}

function countUp(el: HTMLElement): void {
  if (el.dataset.counted) return;
  el.dataset.counted = "1";
  const target = Number((el.dataset.count ?? "0").replace(/[^0-9.]/g, ""));
  const suffix = (el.dataset.count ?? "").replace(/[0-9.,]/g, "");
  const decimals = (el.dataset.count ?? "").includes(".") ? 1 : 0;
  const start = performance.now();
  const tick = (now: number) => {
    const p = Math.min(1, (now - start) / 1300);
    const eased = 1 - Math.pow(1 - p, 3);
    const value = target * eased;
    el.textContent = (decimals ? value.toFixed(1) : Math.round(value).toLocaleString("en-US")) + suffix;
    if (p < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function svgEl(tag: string, attrs: Record<string, string>): SVGElement {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

/* ---------------- dashboard window with callouts ---------------- */
function dashboardWindow(): HTMLElement {
  const rows: Array<[string, string, "healthy" | "degraded" | "failing", string, string]> = [
    ["production", "Postgres 16 · every 6 hours", "healthy", "4 min ago", "110 KiB"],
    ["billing", "Postgres 16 · every 15 min", "degraded", "3 hours ago", "13.8 KiB"],
    ["staging", "daily", "failing", "never", "—"],
    ["analytics", "hourly", "healthy", "12 min ago", "48.2 MiB"],
  ];
  const checks = ["Checksum matches", "Size matches", "Restore exited cleanly", "Tables and sequences counted"];
  const callout = (cls: string, title: string, body: string) =>
    h("div", { class: `lp-callout ${cls}`, "aria-hidden": "true" },
      h("span", { class: "lp-callout-dot" }),
      h("b", {}, title), h("span", {}, body));
  return h("div", { class: "lp-window-wrap rv" },
    h("div", { class: "lp-window-glow", "aria-hidden": "true" }),
    callout("lp-callout-a", "One verdict", "healthy only after a restore"),
    callout("lp-callout-b", "Evidence attached", "every green badge has receipts"),
    h("div", { class: "lp-window", role: "img",
      "aria-label": "Sintry dashboard showing which databases have a verified, restore-tested backup" },
      h("div", { class: "lp-window-bar", "aria-hidden": "true" },
        h("span", { class: "lp-dot lp-dot-r" }), h("span", { class: "lp-dot lp-dot-y" }),
        h("span", { class: "lp-dot lp-dot-g" }),
        h("span", { class: "lp-window-title" }, "sintry — databases"),
        h("span", { class: "lp-window-live" }, h("span", { class: "lp-live-dot" }), "watching")),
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
            ...rows.map(([name, meta, health, verified, size], i) =>
              h("div", { class: "lp-mini-row", style: `--d:${i * 120}ms` },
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

/* ---------------- value cards with mini visuals ---------------- */
function sparkline(points: string, cls: string): SVGElement {
  const svg = svgEl("svg", { viewBox: "0 0 120 36", class: `lp-spark ${cls}`, "aria-hidden": "true" });
  svg.append(svgEl("polyline", { points, fill: "none", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round" }));
  return svg;
}

function valueCard(iconName: "check" | "storage" | "bell" | "database", title: string, body: string, visual: Node): HTMLElement {
  return h("article", { class: "lp-value rv" },
    h("span", { class: "lp-value-icon" }, icon(iconName, 18)),
    h("h3", {}, title, " ", h("span", {}, body)),
    visual);
}

/* ---------------- verification: pipeline + tabbed proof ---------------- */
function pipeline(): HTMLElement {
  const stages: Array<[string, string, string]> = [
    ["01", "Dump", "pg_dump from a read-only role, load-guarded"],
    ["02", "Encrypt", "AES-256-GCM, fresh data key per backup"],
    ["03", "Scratch restore", "pg_restore into a throwaway database"],
    ["04", "Proof", "checksum, size, contents — stamped"],
  ];
  const flow = svgEl("svg", { viewBox: "0 0 1000 24", class: "lp-flow", "aria-hidden": "true", preserveAspectRatio: "none" });
  flow.append(svgEl("line", { x1: "0", y1: "12", x2: "1000", y2: "12", class: "lp-flow-track" }));
  flow.append(svgEl("line", { x1: "0", y1: "12", x2: "1000", y2: "12", class: "lp-flow-pulse" }));
  return h("div", { class: "lp-pipeline anim-scope" },
    h("div", { class: "lp-pipe-eye", "aria-hidden": "true" }, mark(76, "healthy")),
    flow,
    h("ol", { class: "lp-pipe-stages" },
      ...stages.map(([num, title, body], i) =>
        h("li", { class: "lp-pipe-stage", style: `--d:${i * 450}ms` },
          h("span", { class: "lp-pipe-node" }, icon("check", 13)),
          h("span", { class: "lp-pipe-num" }, num),
          h("b", {}, title),
          h("span", {}, body)))));
}

function proofTabs(): HTMLElement {
  const panels: Array<{ id: string; label: string; build: () => HTMLElement }> = [
    { id: "checksum", label: "Checksum", build: () =>
      h("div", { class: "lp-proof-body" },
        h("p", { class: "lp-proof-line" }, h("span", {}, "recorded"), h("code", {}, "sha256 9f2c…a41b")),
        h("p", { class: "lp-proof-line" }, h("span", {}, "stored object"), h("code", {}, "sha256 9f2c…a41b")),
        h("div", { class: "lp-hashbar", "aria-hidden": "true" },
          ...Array.from({ length: 32 }, (_, i) => h("i", { style: `--d:${i * 45}ms` }))),
        h("p", { class: "lp-proof-note" }, "Every byte that landed in your bucket is the byte the dump produced.")) },
    { id: "restore", label: "Restore", build: () =>
      h("div", { class: "lp-proof-body" },
        h("p", { class: "lp-proof-line" }, h("span", {}, "scratch database"), h("code", {}, "sintry-verify-7f3a")),
        h("div", { class: "lp-timing" },
          ...([["dump", 82, "1.9s"], ["encrypt + upload", 64, "1.4s"], ["restore", 92, "2.6s"], ["count + compare", 38, "0.6s"]] as Array<[string, number, string]>)
            .map(([label, pct, time], i) =>
              h("div", { class: "lp-timing-row" },
                h("span", {}, label),
                h("span", { class: "lp-timing-track" },
                  h("i", { style: `--w:${pct}%;--d:${i * 180}ms` })),
                h("code", {}, time)))),
        h("p", { class: "lp-proof-note" }, "pg_restore exits cleanly, or the backup never counts as healthy.")) },
    { id: "contents", label: "Contents", build: () =>
      h("div", { class: "lp-proof-body" },
        h("div", { class: "lp-counts" },
          ...([["tables", "42"], ["sequences", "38"], ["rows sampled", "128400"], ["indexes", "96"]] as Array<[string, string]>)
            .map(([label, value]) =>
              h("div", { class: "lp-count" },
                h("b", { "data-count": value }, "0"),
                h("span", {}, label)))),
        h("p", { class: "lp-proof-note" }, "What came back is counted against the source — not assumed.")) },
  ];
  const tablist = h("div", { class: "lp-tabs", role: "tablist", "aria-label": "Verification proof" });
  const body = h("div", { class: "lp-proof-tabbody" });
  const stamps = h("div", { class: "lp-stamps", "aria-hidden": "true" },
    ...["Checksum", "Size", "Restore", "Contents"].map((label, i) =>
      h("span", { class: "lp-stamp", style: `--d:${600 + i * 420}ms` }, icon("check", 12), label, " passed")));
  const select = (index: number) => {
    tablist.querySelectorAll("button").forEach((btn, i) => {
      btn.setAttribute("aria-selected", String(i === index));
      btn.tabIndex = i === index ? 0 : -1;
    });
    body.replaceChildren(panels[index]!.build());
    body.querySelectorAll<HTMLElement>("[data-count]").forEach((el) => {
      if (reducedMotion()) el.textContent = Number(el.dataset.count).toLocaleString("en-US");
      else countUp(el);
    });
  };
  panels.forEach((panel, i) => {
    const btn = h("button", { type: "button", role: "tab", id: `lp-tab-${panel.id}`,
      "aria-selected": String(i === 0) }, panel.label) as HTMLButtonElement;
    btn.addEventListener("click", () => select(i));
    btn.addEventListener("keydown", (event) => {
      if (event.key === "ArrowRight") select((i + 1) % panels.length);
      if (event.key === "ArrowLeft") select((i + panels.length - 1) % panels.length);
    });
    tablist.append(btn);
  });
  select(0);
  return h("div", { class: "lp-proof-card anim-scope rv" },
    h("div", { class: "lp-proof-head" },
      h("span", { class: "lp-proof-title" }, mark(20, "healthy"), "production — backup proof"),
      h("span", { class: "lp-proof-when mono" }, "verified 4 min ago")),
    tablist, body, stamps);
}

/* ---------------- providers: interactive connection toggle ---------------- */
function providerToggle(): HTMLElement {
  const modes = {
    direct: {
      label: "Direct connection",
      host: "ep-cool-river-123456.eu-central-1.aws.neon.tech",
      verdict: "pg_dump gets a real session. Dump, encrypt, verify — clean.",
      ok: true,
    },
    pooler: {
      label: "Pooler connection",
      host: "ep-cool-river-123456-pooler.eu-central-1.aws.neon.tech",
      verdict: "Transaction pooling breaks pg_dump sessions. Sintry spots the -pooler host and stops you before the first backup.",
      ok: false,
    },
  } as const;
  const hostEl = h("code", { class: "lp-conn-host" }, modes.direct.host);
  const verdictEl = h("p", { class: "lp-conn-verdict" }, modes.direct.verdict);
  const badge = h("span", { class: "pill pill-ok" }, "Ready to dump");
  const buttons = (Object.keys(modes) as Array<keyof typeof modes>).map((key) => {
    const btn = h("button", { type: "button", class: "lp-seg-btn", "aria-pressed": String(key === "direct") },
      modes[key].label) as HTMLButtonElement;
    btn.addEventListener("click", () => {
      buttons.forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      hostEl.textContent = modes[key].host;
      verdictEl.textContent = modes[key].verdict;
      badge.className = `pill ${modes[key].ok ? "pill-ok" : "pill-bad"}`;
      badge.textContent = modes[key].ok ? "Ready to dump" : "Blocked — pooler detected";
    });
    return btn;
  });
  return h("div", { class: "lp-conn rv" },
    h("div", { class: "lp-conn-head" },
      h("b", {}, "The Neon gotcha, handled"),
      h("div", { class: "lp-seg", role: "group", "aria-label": "Connection type" }, ...buttons)),
    h("div", { class: "lp-conn-string", "aria-label": "Connection string anatomy" },
      h("code", {}, "postgres://"),
      h("code", { class: "lp-seg-user" }, "sintry_reader"),
      h("code", {}, ":••••••••@"),
      hostEl,
      h("code", {}, "/production?sslmode=require")),
    h("div", { class: "lp-conn-legend" },
      h("span", {}, h("i", { class: "lp-legend-user" }), "read-only role"),
      h("span", {}, h("i", { class: "lp-legend-host" }), "host Sintry inspects"),
      h("span", {}, h("i", { class: "lp-legend-tls" }), "TLS required")),
    h("div", { class: "lp-conn-foot" }, badge, verdictEl));
}

function providerCards(): HTMLElement {
  const cards: Array<[string, string, string, string]> = [
    ["Neon", "Direct host for dumps", "pooler auto-detected", "ep-…-pooler → blocked"],
    ["Supabase", "Session mode, not transaction", "Storage files noted separately", "pooler :6543 → warned"],
    ["Railway", "Public TCP proxy checked", "egress allowlist shown", "proxy.rlwy.net → ok"],
    ["Any Postgres 14–17", "TLS + read-only role", "version matched pg_dump", "GRANT pg_read_all_data"],
  ];
  return h("div", { class: "lp-provider-grid" },
    ...cards.map(([name, a, b, mono], i) =>
      h("article", { class: "lp-provider-card rv", style: `--d:${i * 110}ms` },
        h("div", { class: "lp-provider-top" }, mark(22), h("b", {}, name),
          h("span", { class: "lp-live-dot", "aria-hidden": "true" })),
        h("p", {}, a), h("p", { class: "lp-provider-dim" }, b),
        h("code", {}, mono))));
}

/* ---------------- storage + encryption envelope ---------------- */
function envelope(): HTMLElement {
  return h("div", { class: "lp-envelope anim-scope rv" },
    h("div", { class: "lp-env-layer lp-env-master" },
      h("span", { class: "lp-env-tag" }, "master key"),
      h("b", {}, "Wraps every data key"),
      h("span", {}, "never touches your bucket")),
    h("div", { class: "lp-env-arrow", "aria-hidden": "true" }, "wraps ↓"),
    h("div", { class: "lp-env-layer lp-env-data" },
      h("span", { class: "lp-env-tag" }, "per-backup data key"),
      h("b", {}, "One key, one backup"),
      h("span", {}, "AES-256-GCM, chunked streaming")),
    h("div", { class: "lp-env-arrow", "aria-hidden": "true" }, "encrypts ↓"),
    h("div", { class: "lp-env-layer lp-env-object" },
      h("span", { class: "lp-env-tag" }, "your bucket"),
      h("code", {}, "s3://your-bucket/…/production.dump.gz.enc"),
      h("span", {}, "multipart · sha256 recorded · write-only credentials")));
}

function bucketVisual(): HTMLElement {
  const objects: Array<[string, string, string]> = [
    ["production/2026-12-21T19:14.dump.gz.enc", "110 KiB", "verified"],
    ["billing/2026-12-21T19:00.dump.gz.enc", "13.8 KiB", "verified"],
    ["analytics/2026-12-21T18:58.dump.gz.enc", "48.2 MiB", "verified"],
    ["staging/2026-12-21T18:30.dump.gz.enc", "—", "failed proof"],
  ];
  return h("div", { class: "lp-bucket rv" },
    h("div", { class: "lp-bucket-head" }, icon("storage", 16),
      h("code", {}, "s3://your-bucket"), h("span", { class: "pill pill-ok" }, "write test passed")),
    ...objects.map(([name, size, state], i) =>
      h("div", { class: "lp-bucket-row", style: `--d:${i * 130}ms` },
        h("code", {}, name),
        h("span", { class: "mono" }, size),
        h("span", { class: `pill ${state === "verified" ? "pill-ok" : "pill-bad"}` }, state))),
    h("p", { class: "lp-bucket-note" },
      "Leave your provider without leaving your backups behind. Download the encrypted copy, or restore it to a brand-new database."));
}

/* ---------------- retention rings ---------------- */
function retention(): HTMLElement {
  const rings: Array<[string, string, number, string]> = [
    ["Every backup", "kept for 24 hours", 106, "The last day, copy by copy — the fat-finger window."],
    ["Daily", "kept for 7 days", 80, "One verified copy per day for the week behind you."],
    ["Weekly", "kept for 4 weeks", 52, "A month of weekly restore points."],
    ["Monthly", "kept for 6 months", 30, "Half a year of monthly anchors. The newest verified copy is never deleted."],
  ];
  const svg = svgEl("svg", { viewBox: "0 0 256 256", class: "lp-rings", role: "img",
    "aria-label": "Sintry retention rings: every backup for 24 hours, daily for 7 days, weekly for 4 weeks, monthly for 6 months" });
  const ringEls = rings.map(([, , r], i) => {
    const circle = svgEl("circle", { cx: "128", cy: "128", r: String(r),
      class: `lp-ring lp-ring-${i}`, fill: "none", "stroke-width": "13",
      "stroke-dasharray": `${Math.round(2 * Math.PI * r * 0.82)} ${Math.round(2 * Math.PI * r * 0.18)}`,
      transform: `rotate(${-90 + i * 47} 128 128)` });
    svg.append(circle);
    return circle;
  });
  const center = svgEl("circle", { cx: "128", cy: "128", r: "17", class: "lp-ring-center" });
  svg.append(center);
  const detail = h("p", { class: "lp-ring-detail" }, rings[0]![3]);
  const buttons = rings.map(([label, span], i) => {
    const btn = h("button", { type: "button", class: "lp-ring-btn", "aria-pressed": String(i === 0) },
      h("b", {}, label), h("span", {}, span)) as HTMLButtonElement;
    const activate = () => {
      buttons.forEach((b, j) => b.setAttribute("aria-pressed", String(j === i)));
      ringEls.forEach((ring, j) => ring.classList.toggle("lp-ring-on", j === i));
      detail.textContent = rings[i]![3];
    };
    btn.addEventListener("click", activate);
    btn.addEventListener("mouseenter", activate);
    btn.addEventListener("focus", activate);
    return btn;
  });
  ringEls[0]!.classList.add("lp-ring-on");
  return h("div", { class: "lp-retention rv" },
    h("div", { class: "lp-rings-wrap anim-scope" }, svg),
    h("div", { class: "lp-ring-controls" }, ...buttons, detail));
}

/* ---------------- alerts mocks ---------------- */
function alertsVisual(): HTMLElement {
  const payload = [
    ["{", ""],
    ['  "event": ', '"backup.verification_failed",'],
    ['  "database": ', '"staging",'],
    ['  "error": ', '"pg_restore exited 1: relation missing",'],
    ['  "signature": ', '"hmac-sha256=9f2c…"'],
    ["}", ""],
  ];
  return h("div", { class: "lp-alerts" },
    h("article", { class: "lp-alert-card rv" },
      h("div", { class: "lp-alert-head" }, h("span", { class: "pill pill-bad" }, "Failing"),
        h("span", { class: "mono" }, "webhook · signed")),
      h("pre", { class: "lp-code", "aria-label": "Example signed webhook payload" },
        ...payload.map(([a, b]) => h("span", {}, h("i", { class: "tk-key" }, a), h("i", { class: "tk-str" }, b), "\n"))),
      h("p", {}, "HMAC-signed, retried, with the plain-words error attached.")),
    h("article", { class: "lp-alert-card rv" },
      h("div", { class: "lp-alert-head" }, icon("bell", 15),
        h("b", {}, "Sintry"), h("span", { class: "mono" }, "19:14")),
      h("p", { class: "lp-mail-subject" }, "staging: last verification failed"),
      h("p", { class: "lp-mail-body" },
        "The 18:30 backup restored with errors, so staging is not counted as healthy. Your last verified copy is from 09:02. Open the proof to see exactly what broke."),
      h("div", { class: "lp-timeline" },
        ...([["18:30", "backup landed"], ["18:31", "restore failed"], ["18:31", "you were paged"]] as Array<[string, string]>)
          .map(([time, label], i) =>
            h("span", { class: "lp-timeline-step", style: `--d:${i * 220}ms` },
              h("i", { "aria-hidden": "true" }), h("code", {}, time), label)))));
}

/* ---------------- how it works: code steps ---------------- */
function codeBlock(title: string, lines: Array<Array<[string, string]>>, copyText: string): HTMLElement {
  const copy = h("button", { type: "button", class: "lp-copy" }, "Copy") as HTMLButtonElement;
  copy.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(copyText); copy.textContent = "Copied"; }
    catch { copy.textContent = "Select + copy"; }
    setTimeout(() => { copy.textContent = "Copy"; }, 1800);
  });
  return h("div", { class: "lp-codeblock" },
    h("div", { class: "lp-codeblock-head" }, h("span", { class: "mono" }, title), copy),
    h("pre", { class: "lp-code" },
      ...lines.map((line) => h("span", {}, ...line.map(([cls, text]) => h("i", { class: cls }, text)), "\n"))));
}

function steps(): HTMLElement {
  const data: Array<[string, string, string, HTMLElement]> = [
    ["01", "Connect.", "Paste a connection string; Sintry checks it and explains anything risky before a single byte moves.",
      codeBlock("read-only role.sql", [
        [["tk-kw", "CREATE ROLE "], ["tk-str", "sintry_reader"], ["", " LOGIN PASSWORD "], ["tk-str", "'••••••••'"], ["", ";"]],
        [["tk-kw", "GRANT "], ["tk-str", "pg_read_all_data"], ["tk-kw", " TO "], ["tk-str", "sintry_reader"], ["", ";"]],
        [["tk-com", "-- that is all the access Sintry needs"]],
      ], "CREATE ROLE sintry_reader LOGIN PASSWORD '…';\nGRANT pg_read_all_data TO sintry_reader;")],
    ["02", "Back up.", "Scheduled dumps from every 15 minutes, one at a time per database, interval never tighter than 3× the last dump.",
      codeBlock("schedule", [
        [["tk-key", "interval   "], ["tk-str", "every 15 min"]],
        [["tk-key", "load guard "], ["tk-str", "≥ 3× last dump (1.9s)"]],
        [["tk-key", "replica    "], ["tk-str", "preferred when available"]],
        [["tk-key", "jitter     "], ["tk-str", "± 90s, no thundering herd"]],
      ], "interval: every 15 min\nload guard: >= 3x last dump")],
    ["03", "Prove it.", "Each copy is restored into a scratch database and counted. Download it, or restore to a new database anytime.",
      codeBlock("proof — production", [
        [["tk-ok", "✓ "], ["", "checksum   "], ["tk-str", "sha256 9f2c…a41b"]],
        [["tk-ok", "✓ "], ["", "restore    "], ["tk-str", "exit 0 in 2.6s"]],
        [["tk-ok", "✓ "], ["", "contents   "], ["tk-str", "42 tables · 128,400 rows"]],
      ], "checksum ok, restore exit 0, 42 tables")],
  ];
  return h("div", { class: "lp-steps anim-scope" },
    h("div", { class: "lp-steps-line", "aria-hidden": "true" }),
    ...data.map(([num, title, body, visual], i) =>
      h("article", { class: "lp-step rv", style: `--d:${i * 140}ms` },
        h("span", { class: "lp-step-num" }, num),
        h("h3", {}, title, " ", h("span", {}, body)),
        visual)));
}

/* ---------------- comparison ---------------- */
function comparison(): HTMLElement {
  const rows: Array<[string, string, string]> = [
    ["Restore-tested every backup", "Rarely, if ever", "Every single copy"],
    ["Copies independent of provider", "Locked in their cloud", "Your bucket, your keys"],
    ["Proof attached to each backup", "A green job tick", "Checksum, restore, counts"],
    ["Provider gotchas handled", "Your problem at 3am", "Pooler + session-mode checks"],
    ["Honest health signal", "“Backup succeeded”", "Healthy means verified"],
  ];
  return h("div", { class: "lp-compare rv" },
    h("table", {},
      h("thead", {}, h("tr", {},
        h("th", { scope: "col" }, ""),
        h("th", { scope: "col" }, "Provider backups"),
        h("th", { scope: "col", class: "lp-compare-sintry" }, mark(18), " Sintry"))),
      h("tbody", {},
        ...rows.map(([label, them, us], i) =>
          h("tr", { style: `--d:${i * 110}ms` },
            h("th", { scope: "row" }, label),
            h("td", { class: "lp-compare-them" }, h("span", { class: "lp-cross", "aria-hidden": "true" }, "✕"), them),
            h("td", { class: "lp-compare-us" }, icon("check", 14), us))))));
}

function sectionHead(num: string, eyebrow: string, title: Node | string, lede: string): HTMLElement {
  return h("div", { class: "lp-section-head rv" },
    h("span", { class: "lp-ghost-num", "aria-hidden": "true" }, num),
    h("p", { class: "lp-eyebrow" }, h("span", { class: "lp-eyebrow-marker", "aria-hidden": "true" }), eyebrow),
    h("h2", { class: "lp-h2 lp-h2-left" }, title),
    h("p", { class: "lp-lede lp-lede-left" }, lede));
}

function announceBar(): HTMLElement {
  const link = h("button", { class: "lp-announce-link", type: "button" },
    "Every backup restore-tested before it counts as healthy",
    h("span", { class: "lp-announce-arrow", "aria-hidden": "true" }, "→"));
  link.addEventListener("click", scrollToId("verification"));
  return h("div", { class: "lp-announce" }, link);
}

export function landingScreen({ signedIn = false }: { signedIn?: boolean } = {}): HTMLElement {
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

  const root = h("div", { class: "landing" },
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
          navLink("Retention", "retention"),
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
          valueCard("check", "Restore-tested.", "Every backup is restored and checked before it counts.",
            sparkline("0,28 20,24 40,26 60,16 80,18 100,8 120,6", "lp-spark-ok")),
          valueCard("storage", "Your bucket.", "Copies live in storage you control, independent of your provider.",
            h("div", { class: "lp-mini-bars", "aria-hidden": "true" },
              ...[38, 55, 44, 70, 62, 88].map((v, i) => h("i", { style: `--h:${v}%;--d:${i * 90}ms` })))),
          valueCard("database", "Encrypted.", "AES-256-GCM envelope encryption on every copy, keys per backup.",
            h("p", { class: "lp-mini-cipher mono", "aria-hidden": "true" }, "SINTRY01 · aes-256-gcm · 9f2c…a41b")),
          valueCard("bell", "Loud when it matters.", "Email and signed webhooks the moment a backup or proof fails.",
            h("div", { class: "lp-mini-alert", "aria-hidden": "true" },
              h("span", { class: "pill pill-bad" }, "Failing"),
              h("span", {}, "staging — paged in 40s"))))),

      h("section", { class: "lp-section lp-center", id: "verification" },
        h("span", { class: "lp-ghost-num", "aria-hidden": "true" }, "01"),
        h("p", { class: "lp-eyebrow" }, h("span", { class: "lp-eyebrow-marker", "aria-hidden": "true" }), "Verification"),
        h("h2", { class: "lp-h2" }, "A backup you haven't restored", h("br"), "is a hope, not a backup."),
        h("p", { class: "lp-lede" },
          "Most backup tools tell you a job finished. Sintry runs the whole pipeline — then shows you the receipts."),
        pipeline(),
        proofTabs()),

      h("section", { class: "lp-section", id: "providers" },
        sectionHead("02", "Providers",
          h("span", {}, "Built for where your", h("br"), "Postgres already lives."),
          "Connect in minutes with a connection string. Try the toggle — this is the check Sintry runs before your first dump."),
        providerToggle(),
        providerCards()),

      h("section", { class: "lp-section", id: "storage" },
        sectionHead("03", "Storage & encryption",
          h("span", {}, "Your bucket.", h("br"), "Your keys. Your exit."),
          "Every copy is envelope-encrypted before it leaves the worker, then written to storage you control with write-only credentials."),
        h("div", { class: "lp-storage-grid" }, envelope(), bucketVisual())),

      h("section", { class: "lp-section", id: "retention" },
        sectionHead("04", "Retention",
          h("span", {}, "The rings are the policy.", h("br"), "Hover them."),
          "The Sintry eye is not decoration — each ring is a retention tier, pruned automatically, newest verified copy always kept."),
        retention()),

      h("section", { class: "lp-section", id: "alerts" },
        sectionHead("05", "Alerts",
          h("span", {}, "Silence means healthy.", h("br"), "Noise means act."),
          "Failed backups, overdue schedules, shrinking dumps and broken connections page you — with the plain-words error, not a status code."),
        alertsVisual()),

      h("section", { class: "lp-section", id: "how" },
        sectionHead("06", "How it works",
          h("span", {}, "Connected before", h("br"), "your coffee cools."),
          "Three steps, each one visible. No agent to install, no snapshot lock-in."),
        steps()),

      h("section", { class: "lp-section", id: "compare" },
        sectionHead("07", "Why Sintry",
          h("span", {}, "Provider backups tell you", h("br"), "a job ran. We prove it."),
          "The difference is not more backups. It is knowing — before the incident — that the copy restores."),
        comparison()),

      h("section", { class: "lp-section lp-faq", id: "faq" },
        h("span", { class: "lp-ghost-num", "aria-hidden": "true" }, "08"),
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
          h("div", { class: "lp-final-eye anim-scope" }, mark(72, "healthy")),
          h("h2", { class: "lp-headline lp-headline-final" }, "Stop hoping.", h("br"), "Start knowing."),
          h("p", { class: "lp-sub" }, "Connect a database and watch the first backup prove itself."),
          h("div", { class: "lp-final-actions" },
            h("a", { class: "btn btn-primary lp-cta", href: connectHref }, "Connect a database"),
            h("button", { class: "btn btn-ghost lp-cta", type: "button", id: "lp-final-proof" }, "Re-run the proof")),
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
          navLink("Retention", "retention", "lp-footer-link"),
          navLink("FAQ", "faq", "lp-footer-link")),
        h("nav", { class: "lp-footer-col", "aria-label": "App" },
          h("h3", {}, "App"),
          h("a", { href: signedIn ? "#/" : "#/login" }, signedIn ? "Dashboard" : "Log in"),
          h("a", { href: connectHref }, "Connect a database"))),
      h("div", { class: "lp-footer-base" },
        h("p", {}, "Healthy means restore-tested — never assumed."),
        h("p", { class: "mono" }, "postgres 14–17 · aes-256-gcm · s3-compatible"))));

  root.querySelector("#lp-final-proof")?.addEventListener("click", scrollToId("verification"));
  requestAnimationFrame(() => observe(root));
  return root;
}
