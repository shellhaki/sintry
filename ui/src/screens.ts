import { api, ApiError, roleAtLeast, type Alert, type AuditEvent, type Backup, type Database, type Me, type StorageTarget, type TestConnectionResult } from "./api.ts";
import { announce, busyButton, customSelect, emptyState, errorState, field, h, healthBadge, icon, mark, openSheet, textInput, toast } from "./dom.ts";
import { absoluteTime, formatBytes, formatDuration, formatInterval, healthLabel, relativeTime, titleCaseRule, type HealthState } from "./format.ts";
import { computeOverview } from "./overview.ts";
import { navigate } from "./router.ts";
import { apiCache, swr } from "./cache.ts";

export interface Ctx { me: Me; setMe: (me: Me | null) => void; rerender: () => void }

function errText(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}

/* ---------------- login ---------------- */

import {
  CODE_LENGTH, RESEND_COOLDOWN_SECONDS, applyBackspace, applyDigit, applyPaste,
  codeValue, emptyCode, isCompleteCode, resendRemainingSeconds, type CodeState,
} from "./auth-code.ts";

/**
 * Simple auth (v3): one centered email form. Requesting a code opens a
 * pop-up with six digit boxes that auto-submits the moment the code is
 * complete — typed or pasted. Wrong code shakes inline, modal stays open.
 */
export function loginScreen(ctx: { setMe: (me: Me) => void }): HTMLElement {
  const email = textInput({ id: "email", type: "email", autocomplete: "email",
    placeholder: "you@company.com", required: true, autofocus: true });
  const errorBox = h("div", {});
  const sendBtn = h("button", { class: "btn btn-primary btn-block", type: "submit" },
    "Email me a code") as HTMLButtonElement;
  const form = h("form", { novalidate: true },
    field("Email", email, "No password. We email you a 6-digit code; first sign-in creates your workspace."),
    errorBox, sendBtn);

  const showError = (message: string) =>
    errorBox.replaceChildren(h("div", { class: "notice notice-bad", role: "alert" }, h("p", {}, message)));

  function openCodeModal(address: string, sentMessage: string): void {
    let state: CodeState = emptyCode();
    let submitting = false;
    let sentAt = Date.now();
    let timer: number | undefined;

    const boxes: HTMLInputElement[] = [];
    const codeError = h("p", { class: "code-error", role: "alert" });
    const status = h("p", { class: "code-status", role: "status" }, sentMessage);
    const resendBtn = h("button", { class: "btn-link", type: "button" }, "Resend code") as HTMLButtonElement;
    const changeBtn = h("button", { class: "btn-link", type: "button" }, "Use a different email");
    const dialog = h("dialog", { class: "dialog code-dialog", "aria-label": "Enter sign-in code" }) as HTMLDialogElement;

    const syncBoxes = () => boxes.forEach((box, i) => { box.value = state[i] ?? ""; });

    const close = () => {
      window.clearInterval(timer);
      dialog.close();
      dialog.remove();
      sendBtn.focus();
    };

    const tickResend = () => {
      const left = resendRemainingSeconds(sentAt, Date.now());
      resendBtn.disabled = left > 0;
      resendBtn.textContent = left > 0 ? `Resend code in ${left}s` : "Resend code";
      if (left === 0) window.clearInterval(timer);
    };
    const startCooldown = () => {
      sentAt = Date.now();
      window.clearInterval(timer);
      tickResend();
      timer = window.setInterval(tickResend, 500);
    };

    const submit = async () => {
      if (submitting || !isCompleteCode(state)) return;
      submitting = true;
      codeError.textContent = "";
      status.textContent = "Checking your code…";
      dialog.setAttribute("aria-busy", "true");
      boxes.forEach((box) => { box.disabled = true; });
      try {
        const me = await api.verifyCode(address, codeValue(state));
        window.clearInterval(timer);
        dialog.close();
        dialog.remove();
        ctx.setMe(me);
        if (me.inviteNotice) toast(me.inviteNotice, "error");
        navigate("#/");
      } catch (error) {
        submitting = false;
        dialog.removeAttribute("aria-busy");
        boxes.forEach((box) => { box.disabled = false; });
        state = emptyCode();
        syncBoxes();
        status.textContent = "";
        codeError.textContent = errText(error);
        dialog.classList.remove("shake");
        void dialog.offsetWidth; // restart the shake animation
        dialog.classList.add("shake");
        boxes[0]?.focus();
      }
    };

    for (let i = 0; i < CODE_LENGTH; i += 1) {
      const box = h("input", {
        class: "code-box", type: "text", inputmode: "numeric", pattern: "[0-9]*",
        maxlength: 1, autocomplete: i === 0 ? "one-time-code" : "off",
        "aria-label": `Digit ${i + 1} of ${CODE_LENGTH}`,
      }) as HTMLInputElement;
      box.addEventListener("input", () => {
        const digit = box.value.replace(/\D/g, "").slice(-1);
        if (!digit) { box.value = state[i] ?? ""; return; }
        state = applyDigit(state, i, digit);
        syncBoxes();
        codeError.textContent = "";
        if (isCompleteCode(state)) void submit();
        else boxes[Math.min(i + 1, CODE_LENGTH - 1)]?.focus();
      });
      box.addEventListener("keydown", (event) => {
        if (event.key === "Backspace") {
          event.preventDefault();
          const hadDigit = Boolean(state[i]);
          state = applyBackspace(state, i);
          syncBoxes();
          if (!hadDigit && i > 0) boxes[i - 1]?.focus();
        } else if (event.key === "ArrowLeft" && i > 0) boxes[i - 1]?.focus();
        else if (event.key === "ArrowRight" && i < CODE_LENGTH - 1) boxes[i + 1]?.focus();
      });
      box.addEventListener("paste", (event) => {
        event.preventDefault();
        state = applyPaste(state, i, event.clipboardData?.getData("text") ?? "");
        syncBoxes();
        codeError.textContent = "";
        if (isCompleteCode(state)) void submit();
        else boxes[Math.min(state.findIndex((d) => !d), CODE_LENGTH - 1)]?.focus();
      });
      box.addEventListener("focus", () => box.select());
      boxes.push(box);
    }

    resendBtn.addEventListener("click", async () => {
      if (resendRemainingSeconds(sentAt, Date.now()) > 0) return;
      resendBtn.disabled = true;
      try {
        const result = await api.requestCode(address);
        status.textContent = result.message;
        codeError.textContent = "";
        state = emptyCode();
        syncBoxes();
        boxes[0]?.focus();
      } catch (error) {
        codeError.textContent = errText(error);
      } finally {
        startCooldown();
      }
    });
    changeBtn.addEventListener("click", () => { close(); email.focus(); email.select(); });
    dialog.addEventListener("click", (event) => { if (event.target === dialog) close(); });
    dialog.addEventListener("cancel", () => { window.clearInterval(timer); sendBtn.focus(); });

    const closeBtn = h("button", { class: "dialog-x", type: "button", "aria-label": "Close" }, "×");
    closeBtn.addEventListener("click", close);
    dialog.append(
      closeBtn,
      h("div", { class: "code-modal" },
        mark(36),
        h("h2", {}, "Check your email"),
        h("p", { class: "sub" },
          "We sent a 6-digit code to ", h("b", {}, address),
          ". Enter it below — it submits itself when complete."),
        h("div", { class: "code-boxes", role: "group", "aria-label": "6-digit sign-in code" }, ...boxes),
        codeError, status,
        h("div", { class: "code-actions" }, resendBtn, changeBtn),
        h("p", { class: "code-foot" }, `Code expires in 10 minutes. Resend unlocks after ${RESEND_COOLDOWN_SECONDS} seconds.`),
      ),
    );
    document.body.append(dialog);
    dialog.showModal();
    startCooldown();
    boxes[0]?.focus();
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.replaceChildren();
    const address = email.value.trim();
    if (!address.includes("@")) { showError("Enter the email you want to sign in with."); email.focus(); return; }
    busyButton(sendBtn, true, "Sending…");
    try {
      const result = await api.requestCode(address);
      openCodeModal(address, result.message);
    } catch (error) { showError(errText(error)); }
    finally { busyButton(sendBtn, false); }
  });

  return h("main", { class: "auth-wrap" },
    h("div", { class: "auth-card" },
      h("a", { class: "brand auth-brand", href: "#/welcome", "aria-label": "Sintry home" },
        mark(30), h("span", {}, "sintry")),
      h("h1", {}, "Sign in to Sintry"),
      h("p", { class: "sub" }, "Verified Postgres backups, in storage you control."),
      form,
      h("p", { class: "auth-foot" },
        "Connection strings are envelope-encrypted and never shown again after you save them."),
    ),
    h("p", { class: "auth-tagline" }, "Healthy means restore-tested — never assumed."),
  );
}

/* ---------------- databases list ---------------- */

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
      toast(`Backup queued for ${db.name}. Verification follows automatically.`);
      try {
        await api.backupNow(db.id);
        apiCache.invalidate("databases");
        window.setTimeout(rerender, 2500);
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


/** Database card kebab: a real dropdown (v17), Supabase menu style.
 *  Open / Back up now / Pause-Resume / Settings / Delete. Keyboard:
 *  arrows move, Esc closes and returns focus, outside click closes. */
function openDbMenu(db: Database, invoker: HTMLButtonElement, ctx: Ctx): void {
  document.querySelector(".db-menu")?.remove();
  const paused = db.status === "paused" || db.health === "paused";
  const allItems: Array<{ label: string; danger?: boolean; minRole?: "admin" | "owner"; run: () => void }> = [
    { label: "Open", run: () => navigate(`#/databases/${db.id}`) },
    { label: "Back up now", run: () => void (async () => {
        try {
          await api.backupNow(db.id);
          toast(`Backup queued for ${db.name}. Verification follows automatically.`);
          window.setTimeout(ctx.rerender, 2500);
        } catch (error) { toast(errText(error), "error"); }
      })() },
    { label: paused ? "Resume watching" : "Pause watching", minRole: "admin", run: () => void (async () => {
        try {
          await api.patchDatabase(db.id, { status: paused ? "watching" : "paused" });
          apiCache.invalidate("databases");
          apiCache.invalidate(`database:${db.id}`);
          toast(paused ? "Watching resumed." : "Watching paused. Existing backups stay put.");
          ctx.rerender();
        } catch (error) { toast(errText(error), "error"); }
      })() },
    { label: "Restore latest backup", run: () => navigate(`#/databases/${db.id}`) },
    { label: "Settings", run: () => navigate(`#/databases/${db.id}/settings`) },
    { label: "Delete permanently", danger: true, minRole: "owner", run: () => {
        const typed = textInput({ id: "del-confirm", autocomplete: "off", placeholder: db.name });
        const deleteFiles = h("input", { type: "checkbox", id: "del-files" }) as HTMLInputElement;
        const confirmBtn = h("button", { class: "btn btn-danger", type: "submit" }, "Delete permanently") as HTMLButtonElement;
        const cancelBtn = h("button", { class: "btn btn-ghost", type: "button" }, "Cancel");
        const form = h("form", { novalidate: true },
          h("p", { class: "muted", style: "margin-bottom:12px" },
            "This permanently deletes the database from Sintry, its backup history and queued jobs. It cannot be undone. To only stop backups, use Pause watching instead."),
          h("label", { style: "display:flex;gap:10px;align-items:flex-start;margin-bottom:18px" },
            deleteFiles, h("span", {}, "Also delete the encrypted backup files from storage. Leave unchecked to keep them in your bucket.")),
          field(`Type \u201c${db.name}\u201d to confirm`, typed),
          h("div", { class: "sheet-actions" }, cancelBtn, confirmBtn));
        const close = openSheet({ title: "Delete database", body: form, variant: "modal", invoker });
        cancelBtn.addEventListener("click", close);
        form.addEventListener("submit", async (event) => {
          event.preventDefault();
          if (typed.value.trim() !== db.name) { toast("Typed name does not match.", "error"); typed.focus(); return; }
          busyButton(confirmBtn, true, "Deleting…");
          try {
            const result = await api.deleteDatabase(db.id, deleteFiles.checked);
            apiCache.invalidate("databases");
            close();
            toast(result.message ?? "Database deleted.");
            ctx.rerender();
          } catch (error) { toast(errText(error), "error"); busyButton(confirmBtn, false); }
        });
      } },
  ];
  const items = allItems.filter((item) => !item.minRole || roleAtLeast(ctx.me, item.minRole));
  const menu = h("div", { class: "db-menu", role: "menu", "aria-label": `Actions for ${db.name}` });
  const buttons = items.map((item) => {
    const btn = h("button", {
      class: `db-menu-item${item.danger ? " db-menu-danger" : ""}`,
      type: "button", role: "menuitem",
    }, item.label) as HTMLButtonElement;
    btn.addEventListener("click", () => { close(); item.run(); });
    return btn;
  });
  // Separator before Delete (when present for this role).
  const deleteIdx = items.findIndex((item) => item.danger);
  if (deleteIdx >= 0) {
    menu.append(...buttons.slice(0, deleteIdx),
      h("div", { class: "db-menu-sep", "aria-hidden": "true" }), buttons[deleteIdx]!);
  } else {
    menu.append(...buttons);
  }
  const close = () => {
    menu.remove();
    invoker.setAttribute("aria-expanded", "false");
    document.removeEventListener("click", outside, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", close);
    window.removeEventListener("scroll", close, true);
  };
  const outside = (e: MouseEvent) => { if (!menu.contains(e.target as Node)) close(); };
  const onKey = (e: KeyboardEvent) => {
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") { e.preventDefault(); close(); invoker.focus(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); buttons[(idx + 1) % buttons.length]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); buttons[(idx - 1 + buttons.length) % buttons.length]?.focus(); }
    else if (e.key === "Home") { e.preventDefault(); buttons[0]?.focus(); }
    else if (e.key === "End") { e.preventDefault(); buttons.at(-1)?.focus(); }
    else if (e.key === "Tab") close();
  };
  document.body.append(menu);
  const rect = invoker.getBoundingClientRect();
  const width = 208;
  menu.style.top = `${Math.min(rect.bottom + 6, window.innerHeight - menu.offsetHeight - 12)}px`;
  menu.style.left = `${Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12))}px`;
  invoker.setAttribute("aria-expanded", "true");
  document.addEventListener("click", outside, true);
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("resize", close);
  window.addEventListener("scroll", close, true);
  buttons[0]?.focus();
}

export function databasesScreen(ctx: Ctx): HTMLElement {
  const root = h("div", {});
  const skeleton = h("div", { class: "skeleton", "aria-busy": "true", "aria-label": "Loading databases" },
    h("div", { class: "skeleton-row" }), h("div", { class: "skeleton-row" }));
  root.append(h("h1", { class: "page-title page-title-lg" }, "Databases"), skeleton);

  const render = (databases: Database[]) => {
    let query = "";
    let status = "all";
    let sort = "name";
    let view: "grid" | "list" = "grid";

    const search = h("input", { class: "input toolbar-search", type: "search",
      placeholder: "Search for a database", "aria-label": "Search for a database" }) as HTMLInputElement;
    const statusSel = customSelect({ class: "toolbar-select", ariaLabel: "Status", options: [
      { value: "all", label: "Status" },
      { value: "healthy", label: "Verified" },
      { value: "failing", label: "Failing" },
      { value: "degraded", label: "Needs attention" },
      { value: "paused", label: "Paused" },
      { value: "pending", label: "Pending" },
    ] });
    const sortSel = customSelect({ class: "toolbar-select", ariaLabel: "Sort databases", options: [
      { value: "name", label: "Sorted by name" },
      { value: "verified", label: "Sorted by last verified" },
      { value: "size", label: "Sorted by size" },
    ] });
    const gridBtn = h("button", { class: "icon-btn view-btn", type: "button",
      "aria-label": "Grid view", "aria-pressed": "true" }, icon("grid", 16)) as HTMLButtonElement;
    const listBtn = h("button", { class: "icon-btn view-btn", type: "button",
      "aria-label": "List view", "aria-pressed": "false" }, icon("list", 16)) as HTMLButtonElement;
    const body = h("div", {});

    const statusLine = (db: Database): HTMLElement => {
      if (db.health === "paused") return h("p", { class: "db-card-status" },
        icon("pause", 16), h("span", {}, "Watching is paused"));
      if (db.health === "failing") return h("p", { class: "db-card-status db-card-bad" },
        h("span", { class: "health-dot health-dot-failing", "aria-hidden": "true" }),
        h("span", {}, "Last backup or verification failed"));
      if (db.health === "degraded") return h("p", { class: "db-card-status db-card-warn" },
        h("span", { class: "health-dot health-dot-degraded", "aria-hidden": "true" }),
        h("span", {}, "Latest copy is not freshly verified"));
      if (db.health === "pending") return h("p", { class: "db-card-status" },
        h("span", { class: "health-dot health-dot-pending", "aria-hidden": "true" }),
        h("span", {}, "First backup on its way"));
      return h("p", { class: "db-card-status" },
        icon("shield", 16),
        h("span", {}, `Verified ${relativeTime(db.lastVerifiedBackupAt)}`));
    };

    const card = (db: Database): HTMLElement => {
      const menuBtn = h("button", { class: "icon-btn db-card-menu", type: "button",
        "aria-label": `Actions for ${db.name}`, "aria-haspopup": "menu",
        "aria-expanded": "false" }, icon("dots", 16)) as HTMLButtonElement;
      menuBtn.addEventListener("click", () => openDbMenu(db, menuBtn, ctx));
      return h("article", { class: "db-card" },
        h("div", { class: "db-card-top" },
          h("div", {},
            h("a", { class: "db-card-name", href: `#/databases/${db.id}` }, db.name),
            h("p", { class: "db-card-meta" },
              `${db.provider}${db.postgresVersion ? ` · Postgres ${db.postgresVersion}` : ""}`)),
          menuBtn),
        h("div", { class: "db-card-foot" },
          statusLine(db),
          h("span", { class: "db-card-size mono" }, formatBytes(db.sizeBytes))));
    };

    const draw = () => {
      gridBtn.setAttribute("aria-pressed", view === "grid" ? "true" : "false");
      listBtn.setAttribute("aria-pressed", view === "list" ? "true" : "false");
      let rows = databases.filter((db) =>
        (!query || db.name.toLowerCase().includes(query))
        && (status === "all" || db.health === status));
      rows = [...rows].sort((a, b) =>
        sort === "size" ? (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0)
        : sort === "verified" ? String(b.lastVerifiedBackupAt ?? "").localeCompare(String(a.lastVerifiedBackupAt ?? ""))
        : a.name.localeCompare(b.name));
      if (rows.length === 0) {
        body.replaceChildren(emptyState(
          databases.length === 0 ? "Connect your first database" : "No databases match",
          databases.length === 0
            ? "Paste a connection string. Sintry encrypts it, takes a backup now, and verifies the restore before calling anything healthy."
            : "Try a different search or status filter.",
          databases.length === 0
            ? connectButton(ctx) : undefined));
        return;
      }
      if (view === "grid") {
        body.replaceChildren(h("div", { class: "db-grid" }, ...rows.map(card)));
      } else {
        body.replaceChildren(h("div", { class: "ledger" },
          h("table", {},
            h("caption", { class: "sr-only" }, "Databases, health, last verified, size"),
            h("thead", {}, h("tr", {},
              h("th", { scope: "col" }, "Database"),
              h("th", { scope: "col" }, "Health"),
              h("th", { scope: "col", class: "num" }, "Last verified"),
              h("th", { scope: "col", class: "num" }, "Last backup"),
              h("th", { scope: "col", class: "num" }, "Size"),
              h("th", { scope: "col", class: "num" }, "Dump"))),
            h("tbody", {}, ...rows.map((db) => h("tr", {},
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
            ))))));
      }
    };
    search.addEventListener("input", () => { query = search.value.trim().toLowerCase(); draw(); });
    statusSel.addEventListener("change", () => { status = statusSel.value; draw(); });
    sortSel.addEventListener("change", () => { sort = sortSel.value; draw(); });
    gridBtn.addEventListener("click", () => { view = "grid"; draw(); });
    listBtn.addEventListener("click", () => { view = "list"; draw(); });

    const verified = databases.filter((d) => d.health === "healthy").length;
    const attention = databases.filter((d) => d.health === "failing" || d.health === "degraded").length;
    const totalSize = databases.reduce((sum, d) => sum + (d.sizeBytes ?? 0), 0);
    const usageRow = (label: string, value: string) => h("div", { class: "usage-row" },
      h("span", { class: "usage-dot", "aria-hidden": "true" }),
      h("span", { class: "usage-label" }, label),
      h("span", { class: "usage-value mono" }, value));

    root.replaceChildren(
      h("h1", { class: "page-title page-title-lg" }, "Databases"),
      verdict(databases),
      h("div", { class: "toolbar" },
        h("label", { class: "toolbar-search-wrap" }, icon("search", 15), search),
        statusSel, sortSel,
        h("div", { class: "toolbar-right" },
          gridBtn, listBtn,
          connectButton(ctx))),
      body,
      h("section", { class: "usage", "aria-label": "Usage" },
        h("div", { class: "usage-head" },
          h("div", {},
            h("h2", { class: "usage-title" }, "Usage"),
            h("p", { class: "usage-sub" }, "Across all watched databases"))),
        usageRow("Backup storage", formatBytes(totalSize)),
        usageRow("Databases watched", String(databases.length)),
        usageRow("Verified databases", `${verified} / ${databases.length}`),
        usageRow("Needs attention", String(attention)),
        usageRow("Verification", "every backup, scratch restore"),
      ),
    );
    draw();
    announce(`${databases.length} databases loaded.`);
  };
  void swr("databases", () => api.databases().then((r) => r.databases), render)
    .catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 401) { ctx.setMe(null); navigate("#/login"); return; }
      root.replaceChildren(errorState(errText(error), ctx.rerender));
    });
  return root;
}

/* ---------------- overview metrics (v12 first view) ---------------- */

const HEALTH_COLORS: Record<HealthState, string> = {
  healthy: "#3ecf8e", degraded: "#fbbf24", failing: "#ef4444",
  pending: "#8f8f8f", paused: "#525252",
};

function donut(byHealth: Record<HealthState, number>, total: number): HTMLElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 120 120");
  svg.setAttribute("class", "ov-donut");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label",
    (Object.keys(byHealth) as HealthState[])
      .map((k) => `${healthLabel(k)}: ${byHealth[k]}`).join(", "));
  const C = 2 * Math.PI * 48;
  let offset = 0;
  const track = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  track.setAttribute("cx", "60"); track.setAttribute("cy", "60"); track.setAttribute("r", "48");
  track.setAttribute("fill", "none"); track.setAttribute("stroke", "rgba(255,255,255,.07)");
  track.setAttribute("stroke-width", "13");
  svg.append(track);
  if (total > 0) {
    for (const key of Object.keys(byHealth) as HealthState[]) {
      const n = byHealth[key];
      if (!n) continue;
      const seg = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      const len = (n / total) * C;
      seg.setAttribute("cx", "60"); seg.setAttribute("cy", "60"); seg.setAttribute("r", "48");
      seg.setAttribute("fill", "none"); seg.setAttribute("stroke", HEALTH_COLORS[key]);
      seg.setAttribute("stroke-width", "13");
      seg.setAttribute("stroke-dasharray", `${Math.max(len - 2, 1)} ${C - len + 2}`);
      seg.setAttribute("stroke-dashoffset", String(-offset));
      seg.setAttribute("transform", "rotate(-90 60 60)");
      svg.append(seg);
      offset += len;
    }
  }
  const wrap = h("div", { class: "ov-donut-wrap" }, svg,
    h("div", { class: "ov-donut-center", "aria-hidden": "true" },
      h("b", {}, total ? `${byHealth.healthy}/${total}` : "0"),
      h("span", {}, "verified")));
  return wrap;
}

export function overviewScreen(ctx: Ctx): HTMLElement {
  const root = h("div", { class: "ov" });
  root.append(
    h("div", { class: "page-head ov-head" },
      h("div", {},
        h("h1", { class: "page-title page-title-lg" }, "Overview"),
        h("p", { class: "page-sub" },
          "Proof first: what is verified, what is failing, and when the last restore actually passed.")),
      connectButton(ctx)),
    h("div", { class: "skeleton", "aria-busy": "true", "aria-label": "Loading overview" },
      h("div", { class: "skeleton-row" }), h("div", { class: "skeleton-row" })),
  );

  let databases: Database[] = [];
  let alerts: Alert[] = [];
  let audit: AuditEvent[] = [];
  let targets: StorageTarget[] = [];
  let recent: Array<Backup & { dbName: string }> = [];
  let loaded = false;
  const loadErrors = new Set<string>();

  const stat = (label: string, value: string, sub: string, tone = "") =>
    h("article", { class: `stat-card ov-stat ${tone}` },
      h("p", { class: "stat-label" }, label),
      h("p", { class: "stat-value" }, value),
      h("p", { class: "stat-sub" }, sub));

  const render = () => {
    if (!loaded) return;
    const m = computeOverview(databases, alerts);
    if (m.total === 0) {
      root.replaceChildren(
        h("div", { class: "page-head ov-head" },
          h("div", {},
            h("h1", { class: "page-title page-title-lg" }, "Overview"),
            h("p", { class: "page-sub" }, "Nothing is being watched yet."))),
        emptyState("Connect your first database",
          "Paste a connection string. Sintry takes a backup immediately and restore-tests it before anything counts as verified.",
          connectButton(ctx)));
      return;
    }
    const maxSize = Math.max(1, ...databases.map((d) => d.sizeBytes ?? 0));
    const sizeBars = [...databases]
      .sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0)).slice(0, 6)
      .map((db) => h("div", { class: "ov-bar-row" },
        h("a", { class: "ov-bar-name", href: `#/databases/${db.id}` }, db.name),
        h("span", { class: "ov-bar-track", "aria-hidden": "true" },
          h("i", { style: `width:${Math.max(3, ((db.sizeBytes ?? 0) / maxSize) * 100)}%;background:${HEALTH_COLORS[db.health]}` })),
        h("span", { class: "mono ov-bar-val" }, formatBytes(db.sizeBytes))));
    const legend = (Object.keys(m.byHealth) as HealthState[])
      .filter((k) => m.byHealth[k] > 0)
      .map((k) => h("li", {},
        h("span", { class: "ov-legend-dot", style: `background:${HEALTH_COLORS[k]}`, "aria-hidden": "true" }),
        h("span", { class: "grow" }, healthLabel(k)),
        h("span", { class: "mono" }, String(m.byHealth[k]))));
    const attention = m.needsAttention.length
      ? m.needsAttention.map((db) => h("div", { class: "ov-row" },
          mark(30, db.health),
          h("div", { class: "grow" },
            h("a", { class: "row-link", href: `#/databases/${db.id}` }, db.name),
            h("div", { class: "db-meta" },
              db.health === "failing"
                ? "Last backup or verification failed — open it for the plain-words error."
                : "Latest copy is not freshly verified.")),
          healthBadge(db.health)))
      : [h("p", { class: "ov-clear" }, icon("shield", 16),
          loadErrors.size > 0
            ? " Some data could not be loaded, so this may not be the full picture."
            : " Nothing needs attention. Every watched database has a fresh, restore-tested copy.")];
    const backupRows = recent.length
      ? recent.slice(0, 6).map((b) => h("div", { class: "ov-row" },
          h("span", { class: `health-dot health-dot-${b.status === "verified" || b.status === "succeeded" ? "healthy" : b.status === "failed" ? "failing" : "pending"}`, "aria-hidden": "true" }),
          h("div", { class: "grow" },
            h("a", { class: "row-link", href: `#/databases/${b.databaseId}` }, b.dbName),
            h("div", { class: "db-meta" },
              `${b.status} · ${relativeTime(b.finishedAt ?? b.startedAt)}`)),
          h("span", { class: "mono ov-bar-val" }, formatBytes(b.sizeBytes))))
      : [h("p", { class: "ov-clear" }, "No backups recorded yet — the first one starts on connect.")];
    const activity = audit.length
      ? audit.slice(0, 6).map((e) => h("div", { class: "ov-row" },
          h("div", { class: "grow" },
            h("span", { class: "ov-activity-action" },
              titleCaseRule(e.action.replaceAll(".", "_"))),
            h("div", { class: "db-meta" }, absoluteTime(e.createdAt))),
          h("span", { class: "mono ov-bar-val" }, relativeTime(e.createdAt))))
      : [h("p", { class: "ov-clear" }, "No activity yet.")];
    const panel = (title: string, href: string, linkLabel: string, ...body: HTMLElement[]) =>
      h("section", { class: "panel ov-panel", "aria-label": title },
        h("div", { class: "ov-panel-head" },
          h("h2", { class: "section-title" }, title),
          h("a", { class: "ov-panel-link", href }, linkLabel, icon("chevron", 13))),
        ...body);

    root.replaceChildren(
      h("div", { class: "page-head ov-head" },
        h("div", {},
          h("h1", { class: "page-title page-title-lg" }, "Overview"),
          verdict(databases)),
        connectButton(ctx)),
      h("div", { class: "ov-stats" },
        stat("Verified", `${m.verified} / ${m.total}`,
          m.verified === m.total ? "Every database restore-tested" : "Restore-tested and fresh",
          m.verified === m.total ? "ov-stat-ok" : ""),
        stat("Failing", String(m.failing),
          m.failing ? "Needs you now" : "Nothing failing",
          m.failing ? "ov-stat-bad" : ""),
        stat("Last proof", m.lastProofAt ? relativeTime(m.lastProofAt) : "never",
          m.lastProofAt ? absoluteTime(m.lastProofAt) : "No verification has passed yet"),
        stat("Backup storage", formatBytes(m.storageBytes),
          targets.length ? `${targets.length} storage target${targets.length === 1 ? "" : "s"}` : "Latest copy per database"),
        stat("Databases watched", String(m.total),
          `${databases.filter((d) => d.status !== "paused").length} active · ${m.byHealth.paused} paused`),
        stat("Open alerts",
          loadErrors.has("alerts") ? "unknown" : String(m.openAlerts),
          loadErrors.has("alerts")
            ? "Alerts could not be loaded — this is not an all-clear"
            : m.openAlerts ? "Unresolved right now" : "All clear",
          m.openAlerts || loadErrors.has("alerts") ? "ov-stat-warn" : "")),
      h("div", { class: "ov-grid" },
        panel("Health breakdown", "#/databases", "All databases",
          h("div", { class: "ov-health" }, donut(m.byHealth, m.total),
            h("ul", { class: "ov-legend" }, ...legend))),
        panel("Needs attention", "#/alerts", "Alerts", ...attention),
        panel("Largest latest copies", "#/storage", "Storage", ...sizeBars),
        panel("Recent backups", "#/databases", "Databases", ...backupRows),
        panel("Recent activity", "#/settings/audit", "Audit log", ...activity),
        panel("Storage", "#/storage", "Manage",
          ...(targets.length
            ? targets.slice(0, 4).map((t) => h("div", { class: "ov-row" },
                icon("storage", 16),
                h("div", { class: "grow" },
                  h("span", { class: "ov-activity-action" }, t.name),
                  h("div", { class: "db-meta" },
                    t.kind === "managed" ? "Sintry-managed" : (t.bucket ?? "Your bucket")))))
            : [h("p", { class: "ov-clear" }, "No storage target yet — add your own bucket under Storage.")])),
      ),
    );
  };

  const fail = (error: unknown) => {
    if (error instanceof ApiError && error.status === 401) {
      ctx.setMe(null); navigate("#/login"); return;
    }
    if (!loaded) root.replaceChildren(errorState(errText(error), ctx.rerender));
  };

  void swr("databases", () => api.databases().then((r) => r.databases), (dbs) => {
    databases = dbs; loaded = true; render();
    // Recent backups: bounded fan-out over the first databases.
    void Promise.allSettled(dbs.slice(0, 6).map((db) =>
      api.backups(db.id).then((r) => r.backups.map((b) => ({ ...b, dbName: db.name })))))
      .then((results) => {
        recent = results
          .flatMap((r) => (r.status === "fulfilled" ? r.value : []))
          .sort((a, b) => String(b.finishedAt ?? b.startedAt ?? "")
            .localeCompare(String(a.finishedAt ?? a.startedAt ?? "")));
        render();
      });
  }).catch(fail);
  void swr("alerts", () => api.alerts().then((r) => r.alerts),
    (rows) => { alerts = rows; loadErrors.delete("alerts"); render(); },
    () => { loadErrors.add("alerts"); render(); }).catch(() => {});
  void swr("audit", () => api.auditEvents(12).then((r) => r.auditEvents),
    (rows) => { audit = rows; loadErrors.delete("audit"); render(); },
    () => { loadErrors.add("audit"); render(); }).catch(() => {});
  void swr("storage-targets", () => api.storageTargets().then((r) => r.storageTargets),
    (rows) => { targets = rows; loadErrors.delete("storage"); render(); },
    () => { loadErrors.add("storage"); render(); }).catch(() => {});
  return root;
}

/* ---------------- connect ---------------- */

/** Connect form shared by the drawer (primary) and #/connect (fallback).
 *  v17: connection string + essentials only. Provider guidance lives on
 *  the Integrations page; the host is detected from the string itself. */
export function connectForm(ctx: Ctx, onDone?: () => void): HTMLElement {
  let tested: TestConnectionResult | null = null;
  let targets: StorageTarget[] = [];

  const name = textInput({ id: "db-name", placeholder: "production", autocomplete: "off", required: true });
  const connection = h("textarea", { id: "conn", class: "input input-mono", rows: 3, autocomplete: "off",
    spellcheck: "false", placeholder: "postgres://sintry_backup:••••@host:5432/database?sslmode=require",
    "aria-describedby": "conn-help" }) as HTMLTextAreaElement;
  const interval = customSelect({ id: "interval", ariaLabel: "Backup interval", value: "1440",
    options: [[15, "Every 15 minutes"], [60, "Hourly"], [360, "Every 6 hours"], [720, "Every 12 hours"], [1440, "Daily"]]
      .map(([value, label]) => ({ value: String(value), label: String(label) })) });
  const storage = customSelect({ id: "storage", ariaLabel: "Storage", options: [],
    placeholder: "Loading storage…" });
  const resultBox = h("div", { "aria-live": "polite" });
  const errorBox = h("div", {});
  const testBtn = h("button", { class: "btn btn-ghost", type: "button" }, "Check connection") as HTMLButtonElement;
  const submitBtn = h("button", { class: "btn btn-primary", type: "submit" }, "Start watching") as HTMLButtonElement;
  const cancelBtn = h("button", { class: "btn btn-ghost", type: "button" }, "Cancel");
  cancelBtn.addEventListener("click", () => { if (onDone) onDone(); else navigate("#/databases"); });

  const showError = (message: string) =>
    errorBox.replaceChildren(h("div", { class: "notice notice-bad", role: "alert" }, h("p", {}, message)));

  const runTest = async (): Promise<boolean> => {
    errorBox.replaceChildren();
    if (!connection.value.trim()) { showError("Paste a connection string first."); connection.focus(); return false; }
    busyButton(testBtn, true, "Checking…");
    try {
      tested = await api.testConnection(connection.value.trim());
      const detected = tested.provider !== "generic"
        ? ` Detected ${tested.provider} from the hostname.` : "";
      resultBox.replaceChildren(
        h("div", { class: tested.warnings.length ? "notice" : "notice notice-ok" },
          h("p", { class: "notice-title" },
            `Parsed: ${tested.database} on ${tested.host}:${tested.port} as ${tested.username}.${detected}`),
          ...(tested.warnings.length
            ? tested.warnings.map((w) => h("p", {}, w))
            : [h("p", {}, "No warnings.")]),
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
    field("Connection string", connection, "Encrypted, never shown again."),
    h("p", { class: "connect-guide-link" },
      h("a", { href: "#/integrations" }, "Provider setup guides →")),
    h("div", { style: "display:flex;gap:10px;margin:-4px 0 20px;flex-wrap:wrap" }, testBtn),
    resultBox,
    h("div", { class: "form-grid" },
      field("Name", name),
      field("Backup interval", interval, "Slows down if dumps run long."),
    ),
    field("Storage", storage),
    errorBox,
    h("div", { class: "sheet-actions" }, cancelBtn, submitBtn),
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
      apiCache.invalidate("databases");
      onDone?.();
      navigate(`#/databases/${created.id}`);
    } catch (error) {
      showError(errText(error));
      busyButton(submitBtn, false);
    }
  });

  void (async () => {
    try {
      targets = (await api.storageTargets()).storageTargets;
      storage.setOptions(targets.length
        ? targets.map((t) => ({ value: t.id,
            label: `${t.name} (${t.kind === "managed" ? "Sintry-managed" : t.bucket ?? "your bucket"})` }))
        : [{ value: "", label: "No storage target yet — add one under Storage" }]);
    } catch { /* storage select stays empty; server explains on submit */ }
  })();

  return form;
}

/** Primary connect path: right slide-in drawer, no page change. */
export function openConnectDrawer(ctx: Ctx, invoker?: HTMLElement): void {
  let close: () => void = () => undefined;
  const body = connectForm(ctx, () => close());
  close = openSheet({
    title: "Connect a database",
    body, variant: "drawer", ...(invoker ? { invoker } : {}),
  });
}

export function connectButton(ctx: Ctx, className = "btn btn-primary",
  label = "Connect database"): HTMLButtonElement {
  const allowed = roleAtLeast(ctx.me, "admin");
  const btn = h("button", {
    class: className, type: "button",
    ...(allowed ? {} : { disabled: true, title: "Only workspace owners and admins can connect databases." }),
  }, icon("plus", 15), label) as HTMLButtonElement;
  if (allowed) btn.addEventListener("click", () => openConnectDrawer(ctx, btn));
  return btn;
}

/** #/connect fallback: same form, full page (deep links keep working). */
export function connectScreen(ctx: Ctx): HTMLElement {
  return h("div", {},
    h("div", { class: "page-head" },
      h("div", {},
        h("h1", { class: "page-title" }, "Connect a database"))),
    h("div", { class: "panel" }, connectForm(ctx)),
  );
}

/* ---------------- integrations (v17) ---------------- */

const READ_ONLY_SQL =
  "CREATE ROLE sintry_backup LOGIN PASSWORD 'choose-a-strong-password';\nGRANT pg_read_all_data TO sintry_backup;";

/** Provider guidance moved out of the connect form (v17): one sparse
 *  card per host, gotcha first, read-only role SQL with copy. */
export function integrationsScreen(ctx: Ctx): HTMLElement {
  const guides: Array<{ name: string; line: string; points: string[] }> = [
    { name: "Neon", line: "Use the direct host — no -pooler.",
      points: ["Copy the direct (non-pooled) connection string from the Neon console.",
        "Pooled connections can break pg_dump; Sintry blocks -pooler hosts before the first dump."] },
    { name: "Supabase", line: "Direct or session mode (5432), not 6543.",
      points: ["Transaction pooling on 6543 cannot hold the session pg_dump needs.",
        "Storage files are not part of a database backup — back those up separately."] },
    { name: "Railway", line: "Use the public TCP proxy connection string.",
      points: ["Sintry checks the proxy host and port before the first dump."] },
    { name: "Any Postgres 14–17", line: "Reachable host, TLS required.",
      points: ["Allowlist Sintry's egress IPs if your provider firewalls by IP.",
        "The dump tool version is matched to your server major version."] },
  ];
  const card = (g: typeof guides[number]) => {
    const copyBtn = h("button", { class: "btn btn-ghost btn-small", type: "button" }, "Copy SQL") as HTMLButtonElement;
    copyBtn.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(READ_ONLY_SQL); toast("Read-only role SQL copied."); }
      catch { toast("Copy failed — select the SQL manually.", "error"); }
    });
    return h("article", { class: "panel integ-card" },
      h("h2", { class: "section-title" }, g.name),
      h("p", { class: "integ-line" }, g.line),
      h("ul", { class: "integ-points" }, ...g.points.map((pt) => h("li", {}, pt))),
      h("details", { class: "connect-disclosure" },
        h("summary", {}, "Read-only role"),
        h("pre", { class: "code" }, READ_ONLY_SQL),
        h("div", { style: "margin-top:10px" }, copyBtn)));
  };
  return h("div", {},
    h("div", { class: "page-head" },
      h("div", {},
        h("h1", { class: "page-title page-title-lg" }, "Integrations"),
        h("p", { class: "page-sub" },
          "Where your Postgres lives, and the one gotcha per host. Connecting itself only needs a connection string.")),
      connectButton(ctx)),
    h("div", { class: "integ-grid" }, ...guides.map(card)));
}
