import { api, ApiError, type Database, type Me, type StorageTarget, type TestConnectionResult } from "./api.ts";
import { announce, busyButton, emptyState, errorState, field, h, healthBadge, mark, textInput, toast } from "./dom.ts";
import { absoluteTime, formatBytes, formatDuration, formatInterval, relativeTime } from "./format.ts";
import { navigate } from "./router.ts";

export interface Ctx { me: Me; setMe: (me: Me | null) => void; rerender: () => void }

function errText(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}

/* ---------------- login ---------------- */

export function loginScreen(ctx: { setMe: (me: Me) => void }): HTMLElement {
  const email = textInput({ id: "email", type: "email", autocomplete: "email", placeholder: "you@company.com", required: true });
  const code = textInput({ id: "code", class: "input code-input", inputmode: "numeric", autocomplete: "one-time-code",
    pattern: "[0-9]{6}", maxlength: 6, placeholder: "000000", "aria-label": "6-digit sign-in code" });
  const errorBox = h("div", {});
  const emailForm = h("form", { novalidate: true });
  const codeForm = h("form", { novalidate: true, hidden: true });
  const sendBtn = h("button", { class: "btn btn-primary", type: "submit", style: "width:100%" }, "Email me a code") as HTMLButtonElement;
  const verifyBtn = h("button", { class: "btn btn-primary", type: "submit", style: "width:100%" }, "Sign in") as HTMLButtonElement;
  const backBtn = h("button", { class: "btn btn-ghost", type: "button", style: "width:100%;margin-top:10px" }, "Use a different email");
  const sentNote = h("p", { class: "field-help", role: "status" });

  const showError = (message: string) => {
    errorBox.replaceChildren(h("div", { class: "notice notice-bad", role: "alert" }, h("p", {}, message)));
  };

  emailForm.append(
    field("Email", email, "No password. We email a 6-digit code; first sign-in creates your workspace."),
    sendBtn,
  );
  codeForm.append(sentNote, field("Sign-in code", code, "Expires in 10 minutes. Check spam if it is slow."), verifyBtn, backBtn);

  emailForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.replaceChildren();
    if (!email.value.includes("@")) { showError("Enter the email you want to sign in with."); email.focus(); return; }
    busyButton(sendBtn, true, "Sending…");
    try {
      const result = await api.requestCode(email.value.trim());
      sentNote.textContent = result.message;
      emailForm.hidden = true;
      codeForm.hidden = false;
      code.focus();
    } catch (error) { showError(errText(error)); }
    finally { busyButton(sendBtn, false); }
  });

  codeForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.replaceChildren();
    if (!/^\d{6}$/.test(code.value.trim())) { showError("Enter the 6-digit code from your email."); code.focus(); return; }
    busyButton(verifyBtn, true, "Checking…");
    try {
      const me = await api.verifyCode(email.value.trim(), code.value.trim());
      ctx.setMe(me);
      navigate("#/");
    } catch (error) { showError(errText(error)); code.select(); }
    finally { busyButton(verifyBtn, false); }
  });

  backBtn.addEventListener("click", () => {
    codeForm.hidden = true; emailForm.hidden = false; code.value = ""; email.focus();
  });

  const hero = h("section", { class: "login-hero" },
    h("div", { class: "rings-bg", "aria-hidden": "true" }, mark(720)),
    h("a", { class: "brand", href: "#/login", "aria-label": "Sintry home" }, mark(30), h("span", {}, "sintry")),
    h("h1", {}, "Backups you can ", h("span", { class: "accent" }, "prove"), ", not just promise."),
    h("p", {}, "Sintry backs up your Postgres on a schedule, encrypts every copy into storage you control, and restores each backup into a scratch database to prove it works. Healthy means verified — never assumed."),
    h("div", { class: "login-proof" },
      h("div", {}, h("b", {}, "every backup"), h("span", {}, "restore-tested")),
      h("div", {}, h("b", {}, "your bucket"), h("span", {}, "or Sintry-managed")),
      h("div", {}, h("b", {}, "AES-256-GCM"), h("span", {}, "encrypted copies")),
    ),
  );

  const side = h("section", { class: "login-side" },
    h("div", { class: "login-card" },
      mark(40),
      h("h2", {}, "Sign in to Sintry"),
      h("p", { class: "sub" }, "Watch every database. Know every copy restores."),
      errorBox, emailForm, codeForm,
      h("p", { class: "login-foot" }, "Connection strings are envelope-encrypted and never shown again after you save them."),
    ),
  );
  return h("div", { class: "login-wrap" }, hero, side);
}

/* ---------------- overview ---------------- */

function verdict(databases: Database[]): HTMLElement {
  if (databases.length === 0) {
    return h("div", {},
      h("h1", { class: "verdict" }, "Nothing is being watched yet."),
      h("p", { class: "verdict-sub" }, "Connect a Postgres database and Sintry takes a first backup immediately, then proves it restores before it counts as healthy."));
  }
  const healthy = databases.filter((d) => d.health === "healthy").length;
  const failing = databases.filter((d) => d.health === "failing").length;
  const attention = databases.filter((d) => d.health === "degraded" || d.health === "failing").length;
  const pending = databases.filter((d) => d.health === "pending").length;
  const noun = databases.length === 1 ? "database" : "databases";
  let title: HTMLElement;
  if (failing > 0) {
    title = h("h1", { class: "verdict" },
      `${healthy} of ${databases.length} ${noun} verified. `,
      h("span", { class: "bad" }, `${failing} failing.`));
  } else if (attention > 0) {
    title = h("h1", { class: "verdict" },
      `${healthy} of ${databases.length} ${noun} verified. `,
      h("span", { class: "warn" }, `${attention} needs attention.`));
  } else if (pending > 0 && healthy === 0) {
    title = h("h1", { class: "verdict" }, "First backups are on their way.");
  } else {
    title = h("h1", { class: "verdict" },
      "Every database is ", h("span", { class: "accent" }, "verified"), ".");
  }
  const lastVerified = databases
    .map((d) => d.lastVerifiedBackupAt).filter(Boolean).sort().at(-1);
  return h("div", {}, title,
    h("p", { class: "verdict-sub" },
      lastVerified
        ? `Most recent proof ${relativeTime(lastVerified)} (${absoluteTime(lastVerified)}). A database only counts as verified when its latest backup restored cleanly in a scratch database.`
        : "A database only counts as verified when its latest backup restored cleanly in a scratch database."));
}

function attentionQueue(databases: Database[], rerender: () => void): HTMLElement | null {
  const rank = { failing: 0, degraded: 1, pending: 2, paused: 3, healthy: 4 } as const;
  const queue = databases
    .filter((d) => d.health === "failing" || d.health === "degraded")
    .sort((a, b) => rank[a.health] - rank[b.health]);
  if (queue.length === 0) return null;
  const anyFailing = queue.some((d) => d.health === "failing");
  const rows = queue.map((db) => {
    const backupBtn = h("button", { class: "btn btn-ghost btn-small", type: "button" }, "Back up now") as HTMLButtonElement;
    backupBtn.addEventListener("click", async () => {
      busyButton(backupBtn, true, "Queueing…");
      try {
        await api.backupNow(db.id);
        toast(`Backup queued for ${db.name}. Verification follows automatically.`);
        rerender();
      } catch (error) { toast(errText(error), "error"); busyButton(backupBtn, false); }
    });
    const reason = db.health === "failing"
      ? "Last backup or verification failed. Open it to see the plain-words error."
      : "Backups are landing but the latest copy is not freshly verified.";
    return h("div", { class: "attention-row" },
      mark(34, db.health),
      h("div", { class: "grow" },
        h("a", { class: "row-link", href: `#/databases/${db.id}` }, db.name),
        h("div", { class: "db-meta" }, reason)),
      healthBadge(db.health),
      backupBtn,
    );
  });
  return h("section", { class: "section", "aria-label": "Needs attention" },
    h("div", { class: "section-head" },
      h("h2", { class: "section-title" }, "Needs attention first"),
      h("span", { class: "eyebrow" }, `${queue.length} open`)),
    h("div", { class: `attention${anyFailing ? " attention-bad" : ""}` }, ...rows));
}

export function overviewScreen(ctx: Ctx): HTMLElement {
  const root = h("div", {});
  const skeleton = h("div", { class: "skeleton", "aria-busy": "true", "aria-label": "Loading databases" },
    h("div", { class: "skeleton-row" }), h("div", { class: "skeleton-row" }), h("div", { class: "skeleton-row" }));
  root.append(h("div", { class: "page-head" }, h("div", {}, h("p", { class: "eyebrow" }, "Watch floor"))), skeleton);

  void (async () => {
    try {
      const { databases } = await api.databases();
      const connectBtn = h("a", { class: "btn btn-primary", href: "#/connect" }, "Connect database");
      const head = h("div", { class: "page-head" }, verdict(databases), connectBtn);
      const parts: HTMLElement[] = [head];
      const queue = attentionQueue(databases, ctx.rerender);
      if (queue) parts.push(queue);

      if (databases.length === 0) {
        parts.push(h("section", { class: "section" },
          emptyState("Connect your first database",
            "Paste a connection string from Neon, Supabase, or any Postgres host. Sintry encrypts it, takes a backup now, and verifies the restore before calling anything healthy.",
            h("a", { class: "btn btn-primary", href: "#/connect" }, "Connect database"))));
      } else {
        const bodyRows = databases.map((db) => {
          const tr = h("tr", {},
            h("td", { class: "cell-main" },
              h("a", { class: "db-name", href: `#/databases/${db.id}` }, db.name),
              h("div", { class: "db-meta" },
                `${db.provider}${db.postgresVersion ? ` · Postgres ${db.postgresVersion}` : ""} · ${formatInterval(db.intervalMinutes)}`)),
            h("td", { "data-label": "Health" }, healthBadge(db.health)),
            h("td", { class: "num", "data-label": "Last verified", title: absoluteTime(db.lastVerifiedBackupAt) },
              relativeTime(db.lastVerifiedBackupAt)),
            h("td", { class: "num", "data-label": "Last backup", title: absoluteTime(db.lastBackupAt) },
              relativeTime(db.lastBackupAt)),
            h("td", { class: "num", "data-label": "Size" }, formatBytes(db.sizeBytes)),
            h("td", { class: "num", "data-label": "Dump" }, formatDuration(db.lastDumpDurationMs)),
          );
          return tr;
        });
        const table = h("table", {},
          h("caption", { class: "sr-only" }, "Databases, health, last verified backup, size and dump duration"),
          h("thead", {}, h("tr", {},
            h("th", { scope: "col" }, "Database"),
            h("th", { scope: "col" }, "Health"),
            h("th", { scope: "col", class: "num" }, "Last verified"),
            h("th", { scope: "col", class: "num" }, "Last backup"),
            h("th", { scope: "col", class: "num" }, "Size"),
            h("th", { scope: "col", class: "num" }, "Dump"),
          )),
          h("tbody", {}, ...bodyRows),
        );
        parts.push(h("section", { class: "section", "aria-label": "All databases" },
          h("div", { class: "section-head" },
            h("h2", { class: "section-title" }, "All databases"),
            h("span", { class: "eyebrow" }, `updated ${new Date().toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false })}`)),
          h("div", { class: "ledger" }, table)));
      }
      root.replaceChildren(...parts);
      announce(`${databases.length} databases loaded.`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { ctx.setMe(null); navigate("#/login"); return; }
      root.replaceChildren(errorState(errText(error), ctx.rerender));
    }
  })();
  return root;
}

/* ---------------- connect ---------------- */

const PROVIDER_HINTS: Record<string, { title: string; body: string; sql: string }> = {
  neon: {
    title: "Neon: use the direct connection string",
    body: "In the Neon console, copy the direct (non-pooled) connection string — the host must not contain -pooler. Pooled connections can break pg_dump. Create a read-only role so Sintry can never write to your database:",
    sql: "CREATE ROLE sintry_backup LOGIN PASSWORD 'choose-a-strong-password';\nGRANT pg_read_all_data TO sintry_backup;",
  },
  supabase: {
    title: "Supabase: direct or session-mode only",
    body: "Use the direct connection string, or the session-mode pooler on port 5432. Transaction-mode pooling (port 6543) does not suit pg_dump. Note: files in Supabase Storage are not part of a database backup. Create a read-only role:",
    sql: "CREATE ROLE sintry_backup LOGIN PASSWORD 'choose-a-strong-password';\nGRANT pg_read_all_data TO sintry_backup;",
  },
  generic: {
    title: "Any Postgres host",
    body: "Sintry connects from outside, so the host must be reachable and allowlist Sintry's egress IPs if your provider firewalls by IP. Require TLS with ?sslmode=require, and use a read-only role:",
    sql: "CREATE ROLE sintry_backup LOGIN PASSWORD 'choose-a-strong-password';\nGRANT pg_read_all_data TO sintry_backup;",
  },
};

export function connectScreen(ctx: Ctx): HTMLElement {
  let provider: "neon" | "supabase" | "generic" = "neon";
  let tested: TestConnectionResult | null = null;
  let targets: StorageTarget[] = [];

  const name = textInput({ id: "db-name", placeholder: "production", autocomplete: "off", required: true });
  const connection = h("textarea", { id: "conn", class: "input input-mono", rows: 3, autocomplete: "off",
    spellcheck: "false", placeholder: "postgres://sintry_backup:••••@host:5432/database?sslmode=require",
    "aria-describedby": "conn-help" }) as HTMLTextAreaElement;
  const interval = h("select", { id: "interval", class: "input" },
    ...[[15, "Every 15 minutes"], [60, "Hourly"], [360, "Every 6 hours"], [720, "Every 12 hours"], [1440, "Daily"]]
      .map(([value, label]) => h("option", { value: String(value), ...(value === 1440 ? { selected: true } : {}) }, String(label))),
  ) as HTMLSelectElement;
  const storage = h("select", { id: "storage", class: "input" }) as HTMLSelectElement;
  const hintBox = h("div", {});
  const resultBox = h("div", { "aria-live": "polite" });
  const errorBox = h("div", {});
  const testBtn = h("button", { class: "btn btn-ghost", type: "button" }, "Check connection string") as HTMLButtonElement;
  const submitBtn = h("button", { class: "btn btn-primary", type: "submit" }, "Start watching") as HTMLButtonElement;

  const renderHint = () => {
    const hint = PROVIDER_HINTS[provider] ?? PROVIDER_HINTS.generic!;
    hintBox.replaceChildren(h("div", { class: "notice notice-ok" },
      h("p", { class: "notice-title" }, hint.title),
      h("p", {}, hint.body),
      h("pre", { class: "code", style: "margin-top:10px" }, hint.sql)));
  };

  const providerCards = (["neon", "supabase", "generic"] as const).map((key) => {
    const labels = {
      neon: ["Neon", "Direct connection string, no -pooler host."],
      supabase: ["Supabase", "Direct or session-mode pooler (5432)."],
      generic: ["Other Postgres", "Any reachable host with TLS."],
    } as const;
    const card = h("button", { class: "provider-card", type: "button", "aria-pressed": key === provider ? "true" : "false" },
      h("b", {}, labels[key][0]), h("span", {}, labels[key][1]));
    card.addEventListener("click", () => {
      provider = key;
      for (const el of providerCards) el.setAttribute("aria-pressed", el === card ? "true" : "false");
      renderHint();
    });
    return card;
  });

  const showError = (message: string) =>
    errorBox.replaceChildren(h("div", { class: "notice notice-bad", role: "alert" }, h("p", {}, message)));

  const runTest = async (): Promise<boolean> => {
    errorBox.replaceChildren();
    if (!connection.value.trim()) { showError("Paste a connection string first."); connection.focus(); return false; }
    busyButton(testBtn, true, "Checking…");
    try {
      tested = await api.testConnection(connection.value.trim());
      const detected = tested.provider !== provider
        ? ` That host looks like ${tested.provider === "generic" ? "a generic Postgres" : tested.provider} — Sintry detected it from the hostname.` : "";
      resultBox.replaceChildren(
        h("div", { class: tested.warnings.length ? "notice" : "notice notice-ok" },
          h("p", { class: "notice-title" },
            `Parsed: ${tested.database} on ${tested.host}:${tested.port} as ${tested.username}.${detected}`),
          ...(tested.warnings.length
            ? tested.warnings.map((w) => h("p", {}, w))
            : [h("p", {}, "No warnings. The live connection test runs in the worker with the first backup — the API never opens a raw connection to your database.")]),
        ));
      if (!name.value.trim()) name.value = tested.database;
      return true;
    } catch (error) {
      tested = null;
      resultBox.replaceChildren();
      showError(errText(error));
      return false;
    } finally { busyButton(testBtn, false); }
  };
  testBtn.addEventListener("click", () => void runTest());
  connection.addEventListener("input", () => { tested = null; });

  const form = h("form", { novalidate: true },
    h("div", { class: "provider-row", role: "group", "aria-label": "Where is this database hosted?" }, ...providerCards),
    hintBox,
    field("Connection string", connection,
      "Envelope-encrypted at rest, never shown again. Use the read-only role above, not your admin user."),
    h("div", { style: "display:flex;gap:10px;margin:-4px 0 20px;flex-wrap:wrap" }, testBtn),
    resultBox,
    h("div", { class: "form-grid" },
      field("Name", name, "How it appears on the watch floor."),
      field("Backup interval", interval, "Sintry slows down automatically if dumps take long — never more often than 3× the dump time."),
    ),
    field("Storage", storage, "Where encrypted copies land. Managed storage or your own bucket."),
    errorBox,
    h("div", { style: "display:flex;gap:10px;justify-content:flex-end;margin-top:8px" },
      h("a", { class: "btn btn-ghost", href: "#/" }, "Cancel"), submitBtn),
  );

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.replaceChildren();
    if (!name.value.trim()) { showError("Give this database a name."); name.focus(); return; }
    if (!tested && !(await runTest())) return;
    busyButton(submitBtn, true, "Connecting…");
    try {
      const created = await api.createDatabase({
        name: name.value.trim(),
        connectionString: connection.value.trim(),
        intervalMinutes: Number(interval.value),
        ...(storage.value ? { storageTargetId: storage.value } : {}),
      });
      connection.value = "";
      toast(`${created.name} is being watched. First backup queued — it counts once verification passes.`);
      navigate(`#/databases/${created.id}`);
    } catch (error) {
      showError(errText(error));
      busyButton(submitBtn, false);
    }
  });

  void (async () => {
    try {
      targets = (await api.storageTargets()).storageTargets;
      storage.replaceChildren(
        ...(targets.length
          ? targets.map((t) => h("option", { value: t.id },
              `${t.name} (${t.kind === "managed" ? "Sintry-managed" : t.bucket ?? "your bucket"})`))
          : [h("option", { value: "" }, "No storage target yet — add one under Storage")]),
      );
    } catch { /* storage select stays empty; server explains on submit */ }
  })();

  renderHint();
  return h("div", {},
    h("div", { class: "page-head" },
      h("div", {},
        h("h1", { class: "page-title" }, "Connect a database"),
        h("p", { class: "page-sub" }, "Under five minutes: paste a connection string, pick where copies land, and Sintry proves the first restore before calling it healthy."))),
    h("div", { class: "steps", "aria-label": "Progress" },
      h("span", { class: "step step-on" }, h("span", { class: "dot" }, "1"), "Connection"),
      h("span", { class: "step" }, h("span", { class: "dot" }, "2"), "First backup"),
      h("span", { class: "step" }, h("span", { class: "dot" }, "3"), "Verified")),
    h("div", { class: "panel" }, form),
  );
}
