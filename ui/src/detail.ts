import { api, ApiError, roleAtLeast, type Backup, type Database, type Policy, type Verification } from "./api.ts";
import type { Ctx } from "./screens.ts";
import { busyButton, customSelect, emptyState, errorState, field, h, healthBadge, mark, openDialog, openSheet, spinner, textInput, toast } from "./dom.ts";
import { absoluteTime, formatBytes, formatDuration, formatInterval, relativeTime, shortId, titleCaseRule } from "./format.ts";
import { navigate } from "./router.ts";
import { apiCache, swr } from "./cache.ts";

function errText(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}

function backupPill(backup: Backup): HTMLElement {
  if (backup.status === "succeeded") return h("span", { class: "pill pill-ok" }, "succeeded");
  if (backup.status === "failed") return h("span", { class: "pill pill-bad" }, "failed");
  if (backup.status === "running") return h("span", { class: "pill pill-warn" }, "running");
  return h("span", { class: "pill" }, backup.status);
}

function checkRows(verification: Verification): HTMLElement {
  const checks = verification.checks ?? {};
  const entries = Object.entries(checks);
  if (entries.length === 0) {
    return h("p", { class: "muted" }, verification.error ?? "No check detail recorded.");
  }
  return h("div", { class: "check-list" },
    ...entries.map(([name, check]) => {
      const passed = check?.passed === true;
      const detail = Object.entries(check ?? {})
        .filter(([key]) => key !== "passed")
        .map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
        .join(" · ");
      return h("div", { class: "check-row" },
        mark(20, passed ? "healthy" : "failing"),
        h("div", { class: "grow" },
          h("b", {}, titleCaseRule(name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase())),
          detail ? h("div", { class: "sha" }, detail) : null),
        h("span", { class: `pill ${passed ? "pill-ok" : "pill-bad"}` }, passed ? "passed" : "failed"),
      );
    }));
}

function restoreDialog(backup: Backup, db: Database, invoker: HTMLElement): void {
  const target = h("textarea", { id: "restore-target", class: "input input-mono", rows: 3, autocomplete: "off",
    spellcheck: "false", placeholder: "postgres://user:••••@host:5432/new-database?sslmode=require" }) as HTMLTextAreaElement;
  const confirm = textInput({ id: "restore-confirm", autocomplete: "off", placeholder: "Only needed when restoring over the source" });
  const errorBox = h("div", {});
  const submit = h("button", { class: "btn btn-primary", type: "submit" }, "Queue restore") as HTMLButtonElement;
  const form = h("form", { class: "dialog-body", novalidate: true },
    h("p", { class: "muted", style: "margin-bottom:18px" },
      `Backup from ${absoluteTime(backup.finishedAt ?? backup.startedAt)} (${formatBytes(backup.sizeBytes)}). The target's contents are replaced.`),
    field("Target connection string", target, "Encrypted, never shown again."),
    field("Confirm database name", confirm, `Only when restoring over ${db.name} itself.`),
    errorBox,
    h("div", { class: "dialog-actions" }, submit),
  );
  const close = openDialog("Restore backup", form, invoker);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.replaceChildren();
    if (!target.value.trim()) {
      errorBox.replaceChildren(h("div", { class: "notice notice-bad", role: "alert" },
        h("p", {}, "Paste the target connection string.")));
      target.focus();
      return;
    }
    busyButton(submit, true, "Queueing…");
    try {
      const result = await api.restore(backup.id, {
        targetConnectionString: target.value.trim(),
        ...(confirm.value.trim() ? { confirmDatabaseName: confirm.value.trim() } : {}),
      });
      target.value = "";
      close();
      toast(result.warnings.length
        ? `Restore queued. Heads up: ${result.warnings[0]}`
        : "Restore queued. The worker decrypts, restores, and audits it.");
    } catch (error) {
      errorBox.replaceChildren(h("div", { class: "notice notice-bad", role: "alert" }, h("p", {}, errText(error))));
      busyButton(submit, false);
    }
  });
}

async function toggleVerifications(row: HTMLElement, backup: Backup): Promise<void> {
  const existing = row.nextElementSibling;
  if (existing?.classList.contains("verify-row")) { existing.remove(); return; }
  const cell = h("td", { colspan: 6 }, spinner("Loading verification proof…"));
  const detailRow = h("tr", { class: "verify-row" }, cell);
  row.after(detailRow);
  try {
    const { verifications } = await api.verifications(backup.id);
    if (verifications.length === 0) {
      cell.replaceChildren(h("p", { class: "muted" },
        backup.status === "succeeded"
          ? "No verification recorded yet for this backup. It does not count as proof until one passes."
          : "Verification runs after a backup succeeds."));
      return;
    }
    cell.replaceChildren(...verifications.map((verification) =>
      h("div", { style: "margin-bottom:16px" },
        h("div", { style: "display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:10px" },
          h("span", { class: `pill ${verification.status === "passed" ? "pill-ok" : verification.status === "failed" ? "pill-bad" : "pill-warn"}` },
            `verification ${verification.status}`),
          h("span", { class: "mono muted" },
            `${absoluteTime(verification.finishedAt ?? verification.startedAt)} · ${formatDuration(verification.durationMs)}`),
          verification.error ? h("span", { class: "muted" }, verification.error) : null,
        ),
        checkRows(verification),
      )));
  } catch (error) {
    cell.replaceChildren(h("p", { role: "alert" }, errText(error)));
  }
}

function backupsTab(
  db: Database,
  backups: Backup[],
  ctx: Ctx,
  nextCursor: string | null,
): HTMLElement {
  if (backups.length === 0) {
    return emptyState("No backups yet",
      db.health === "paused"
        ? "Watching is paused, so no new backups are being taken."
        : "The first backup is queued. It appears here with its verification proof as soon as the worker finishes.");
  }
  const rowFor = (backup: Backup) => {
    const verifyBtn = h("button", { class: "btn btn-ghost btn-small", type: "button",
      "aria-label": `Verification proof for backup ${shortId(backup.id)}` }, "Proof");
    const ownerOnly = roleAtLeast(ctx.me, "owner");
    const downloadBtn = h("button", { class: "btn btn-ghost btn-small", type: "button",
      ...(backup.status !== "succeeded" || !ownerOnly
        ? { disabled: true, title: ownerOnly ? "" : "Only the workspace owner can download backups." }
        : {}) }, "Download") as HTMLButtonElement;
    const restoreBtn = h("button", { class: "btn btn-primary btn-small", type: "button",
      ...(backup.status !== "succeeded" || !ownerOnly
        ? { disabled: true, title: ownerOnly ? "" : "Only the workspace owner can restore backups." }
        : {}) }, "Restore") as HTMLButtonElement;
    const manifest = backup.manifest;
    const fingerprint = manifest?.schemaFingerprint;
    const tr = h("tr", {},
      h("td", { class: "cell-main" },
        h("div", { style: "display:flex;gap:10px;align-items:center;flex-wrap:wrap" },
          h("b", {}, absoluteTime(backup.finishedAt ?? backup.startedAt)), backupPill(backup)),
        h("div", { class: "db-meta mono" },
          `${shortId(backup.id)}${fingerprint ? ` · ${fingerprint.tables} tables · ${fingerprint.sequences} sequences` : ""}${manifest?.postgresVersion ? ` · PG ${manifest.postgresVersion}` : ""}`),
        backup.error ? h("div", { class: "db-meta", style: "color:var(--red)" }, backup.error) : null,
        backup.sha256 ? h("div", { class: "sha", title: backup.sha256 }, `sha256 ${backup.sha256.slice(0, 24)}…`) : null,
      ),
      h("td", { class: "num", "data-label": "Size" }, formatBytes(backup.sizeBytes)),
      h("td", { class: "num", "data-label": "Duration" },
        formatDuration(manifest?.durationMs ?? null)),
      h("td", { "data-label": "Actions" },
        h("div", { class: "actions" }, verifyBtn, downloadBtn, restoreBtn)),
    );
    verifyBtn.addEventListener("click", () => void toggleVerifications(tr, backup));
    downloadBtn.addEventListener("click", async () => {
      busyButton(downloadBtn, true, "Signing…");
      try {
        const { url, expiresInSeconds } = await api.download(backup.id);
        toast(`Download link signed — valid ${Math.round(expiresInSeconds / 60)} minutes. The file is encrypted; decrypt with your Sintry key material.`);
        window.open(url, "_blank", "noopener");
      } catch (error) { toast(errText(error), "error"); }
      finally { busyButton(downloadBtn, false); }
    });
    restoreBtn.addEventListener("click", () => restoreDialog(backup, db, restoreBtn));
    return tr;
  };
  const tbody = h("tbody", {}, ...backups.map(rowFor));
  const wrap = h("div", { class: "ledger" },
    h("table", {},
      h("caption", { class: "sr-only" }, `Backups for ${db.name} with verification proof, download and restore`),
      h("thead", {}, h("tr", {},
        h("th", { scope: "col" }, "Backup"),
        h("th", { scope: "col", class: "num" }, "Size"),
        h("th", { scope: "col", class: "num" }, "Duration"),
        h("th", { scope: "col", class: "num" }, "Actions"),
      )),
      tbody,
    ));
  if (nextCursor) {
    let cursor: string | null = nextCursor;
    const moreBtn = h("button", { class: "btn btn-ghost btn-small", type: "button" },
      "Load older backups") as HTMLButtonElement;
    moreBtn.addEventListener("click", async () => {
      if (!cursor) return;
      busyButton(moreBtn, true, "Loading…");
      try {
        const page = await api.backups(db.id, cursor);
        tbody.append(...page.backups.map(rowFor));
        cursor = page.nextCursor;
        if (!cursor) moreBtn.remove();
        else busyButton(moreBtn, false);
      } catch (error) { toast(errText(error), "error"); busyButton(moreBtn, false); }
    });
    wrap.append(h("div", { style: "padding:14px" }, moreBtn));
  }
  return wrap;
}

function policyTab(db: Database, policy: Policy, rerender: () => void, ctx: Ctx): HTMLElement {
  const number = (id: string, value: number, min: number, max: number) =>
    textInput({ id, type: "number", value: String(value), min: String(min), max: String(max), required: true });
  const interval = customSelect({ id: "p-interval", ariaLabel: "Backup interval",
    value: String(db.intervalMinutes),
    options: [[15, "Every 15 minutes"], [60, "Hourly"], [360, "Every 6 hours"], [720, "Every 12 hours"], [1440, "Daily"], [10080, "Weekly"]]
      .map(([value, label]) => ({ value: String(value), label: String(label) })) });
  const floor = number("p-floor", policy.intervalFloorMinutes, 15, 10080);
  const keepAll = number("p-keepall", policy.retention.keepAllHours, 0, 8784);
  const daily = number("p-daily", policy.retention.dailyDays, 0, 3660);
  const weekly = number("p-weekly", policy.retention.weeklyWeeks, 0, 520);
  const monthly = number("p-monthly", policy.retention.monthlyMonths, 0, 240);
  const mode = customSelect({ id: "p-mode", ariaLabel: "Verification",
    value: policy.verificationMode,
    options: [
      { value: "every", label: "Verify every backup (recommended)" },
      { value: "sampled", label: "Sampled verification" },
    ] });
  const errorBox = h("div", {});
  const save = h("button", { class: "btn btn-primary", type: "submit" }, "Save policy") as HTMLButtonElement;

  const form = h("form", { novalidate: true },
    h("div", { class: "form-grid" },
      field("Backup interval", interval),
      field("Interval floor (minutes)", floor, "Never more often than 3× the last dump."),
      field("Keep every backup (hours)", keepAll),
      field("Then daily copies (days)", daily),
      field("Then weekly copies (weeks)", weekly),
      field("Then monthly copies (months)", monthly),
    ),
    field("Verification", mode, "Sampled = some copies not restore-tested."),
    errorBox,
    h("div", { class: "sheet-actions" }, save),
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.replaceChildren();
    const values = [floor, keepAll, daily, weekly, monthly].map((input) => Number(input.value));
    if (values.some((v) => !Number.isInteger(v) || v < 0)) {
      errorBox.replaceChildren(h("div", { class: "notice notice-bad", role: "alert" },
        h("p", {}, "Retention values must be whole numbers, zero or more.")));
      return;
    }
    busyButton(save, true, "Saving…");
    try {
      if (Number(interval.value) !== db.intervalMinutes) {
        await api.patchDatabase(db.id, { intervalMinutes: Number(interval.value) });
      }
      await api.putPolicy(db.id, {
        intervalFloorMinutes: values[0] ?? 15,
        retention: { keepAllHours: values[1] ?? 0, dailyDays: values[2] ?? 0, weeklyWeeks: values[3] ?? 0, monthlyMonths: values[4] ?? 0 },
        verificationMode: mode.value as "every" | "sampled",
      });
      toast("Policy saved.");
      closeSheet();
      rerender();
    } catch (error) {
      errorBox.replaceChildren(h("div", { class: "notice notice-bad", role: "alert" }, h("p", {}, errText(error))));
      busyButton(save, false);
    }
  });
  let closeSheet: () => void = () => undefined;
  const editBtn = h("button", { class: "btn btn-primary", type: "button",
    ...(roleAtLeast(ctx.me, "admin")
      ? {} : { disabled: true, title: "Only workspace owners and admins can change the policy." }),
  }, "Edit policy") as HTMLButtonElement;
  editBtn.addEventListener("click", () => {
    closeSheet = openSheet({ title: `Policy — ${db.name}`,
      subtitle: "The newest verified backup is never pruned.",
      body: form, variant: "drawer", invoker: editBtn });
  });
  const row = (label: string, value: string) => h("div", { class: "ov-row" },
    h("span", { class: "grow muted" }, label), h("span", { class: "mono" }, value));
  return h("div", { class: "panel" },
    h("div", { class: "big-mark" },
      mark(84, db.health),
      h("div", { class: "retention-rings", "aria-label": "Retention layers" },
        h("span", { class: "pill" }, `every backup · ${policy.retention.keepAllHours}h`),
        h("span", { class: "pill" }, `daily · ${policy.retention.dailyDays}d`),
        h("span", { class: "pill" }, `weekly · ${policy.retention.weeklyWeeks}w`),
        h("span", { class: "pill" }, `monthly · ${policy.retention.monthlyMonths}m`)),
      h("p", { class: "muted", style: "max-width:520px" },
        "The rings are the retention layers. Editing opens a drawer — you stay on this database.")),
    h("div", { style: "margin-top:22px" },
      row("Backup interval", formatInterval(db.intervalMinutes)),
      row("Interval floor", `${policy.intervalFloorMinutes} min`),
      row("Verification", policy.verificationMode === "every" ? "every backup" : "sampled")),
    h("div", { class: "sheet-actions" }, editBtn));
}

function settingsTab(db: Database, ctx: Ctx): HTMLElement {
  const name = textInput({ id: "s-name", value: db.name, required: true, maxlength: 120 });
  const saveName = h("button", { class: "btn btn-ghost", type: "submit" }, "Rename") as HTMLButtonElement;
  const canManage = roleAtLeast(ctx.me, "admin");
  const isOwner = roleAtLeast(ctx.me, "owner");
  const pauseBtn = h("button", { class: "btn btn-ghost", type: "button",
    ...(canManage ? {} : { disabled: true, title: "Only workspace owners and admins can pause watching." }) },
    db.status === "paused" ? "Resume watching" : "Pause watching") as HTMLButtonElement;
  const deleteBtn = h("button", { class: "btn btn-danger", type: "button",
    ...(isOwner ? {} : { disabled: true, title: "Only the workspace owner can delete a database." }) },
    "Delete database permanently") as HTMLButtonElement;

  const renameBtn = h("button", { class: "btn btn-ghost btn-small", type: "button",
    ...(canManage ? {} : { disabled: true, title: "Only workspace owners and admins can rename." }) },
    "Rename") as HTMLButtonElement;
  renameBtn.addEventListener("click", () => {
    const form = h("form", { novalidate: true },
      field("Database name", name),
      h("div", { class: "sheet-actions" }, saveName));
    const close = openSheet({ title: "Rename database", body: form, variant: "modal", invoker: renameBtn });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!name.value.trim()) { toast("Name cannot be empty.", "error"); name.focus(); return; }
      busyButton(saveName, true, "Saving…");
      try {
        await api.patchDatabase(db.id, { name: name.value.trim() });
        apiCache.invalidate("databases");
        close(); toast("Renamed."); ctx.rerender();
      } catch (error) { toast(errText(error), "error"); busyButton(saveName, false); }
    });
  });

  pauseBtn.addEventListener("click", async () => {
    const next = db.status === "paused" ? "watching" : "paused";
    busyButton(pauseBtn, true, "Working…");
    toast(next === "paused" ? "Watching paused. Existing backups stay put." : "Watching resumed.");
    try {
      await api.patchDatabase(db.id, { status: next });
      apiCache.invalidate("databases");
      apiCache.invalidate(`database:${db.id}`);
      ctx.rerender();
    } catch (error) { toast(errText(error), "error"); busyButton(pauseBtn, false); }
  });

  deleteBtn.addEventListener("click", () => {
    const typed = textInput({ id: "del-confirm", autocomplete: "off", placeholder: db.name });
    const deleteFiles = h("input", { type: "checkbox", id: "del-files" }) as HTMLInputElement;
    const confirmBtn = h("button", { class: "btn btn-danger", type: "submit" }, "Delete permanently") as HTMLButtonElement;
    const form = h("form", { class: "dialog-body", novalidate: true },
      h("p", { class: "muted", style: "margin-bottom:12px" },
        "This permanently deletes the database from Sintry, its backup history and queued jobs. It cannot be undone. To only stop backups, use Pause watching instead."),
      h("label", { style: "display:flex;gap:10px;align-items:flex-start;margin-bottom:18px" },
        deleteFiles, h("span", {}, "Also delete the encrypted backup files from storage. Leave unchecked to keep them in your bucket.")),
      field(`Type “${db.name}” to confirm`, typed),
      h("div", { class: "dialog-actions" }, confirmBtn),
    );
    const close = openDialog("Delete database", form, deleteBtn);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (typed.value.trim() !== db.name) { toast("Typed name does not match.", "error"); typed.focus(); return; }
      busyButton(confirmBtn, true, "Deleting…");
      try {
        const result = await api.deleteDatabase(db.id, deleteFiles.checked);
        apiCache.invalidate("databases");
        close();
        toast(result.message ?? "Database deleted.");
        navigate("#/databases");
      } catch (error) { toast(errText(error), "error"); busyButton(confirmBtn, false); }
    });
  });

  return h("div", { class: "grid-2" },
    h("div", { class: "panel" },
      h("h3", { class: "section-title", style: "margin-bottom:18px" }, "Identity"),
      h("div", { style: "display:flex;align-items:center;justify-content:space-between;gap:14px" },
        h("span", { style: "font-weight:550" }, db.name), renameBtn),
      h("dl", { class: "kv", style: "margin-top:22px" },
        h("dt", {}, "Provider"), h("dd", {}, db.provider),
        h("dt", {}, "Postgres"), h("dd", { class: "mono" }, db.postgresVersion ?? "detected on first backup"),
        h("dt", {}, "Database ID"), h("dd", { class: "mono" }, db.id),
        h("dt", {}, "Status"), h("dd", {}, db.status),
        ...(db.lastError
          ? [h("dt", {}, "Last error"), h("dd", { style: "color:var(--red)" }, db.lastError)]
          : []),
      )),
    h("div", { class: "panel" },
      h("h3", { class: "section-title", style: "margin-bottom:12px" }, "Watching"),
      h("p", { class: "muted", style: "margin-bottom:18px" },
        db.status === "paused"
          ? "Paused: no scheduled backups, no alerts about overdue copies."
          : `Backing up ${formatInterval(db.intervalMinutes)}, verifying each copy, alerting on failure.`),
      h("div", { style: "display:flex;gap:10px;flex-wrap:wrap" }, pauseBtn),
      h("h3", { class: "section-title", style: "margin:28px 0 12px" }, "Danger zone"),
      h("p", { class: "muted", style: "margin-bottom:18px" },
        "Delete removes this database and its backup history from Sintry permanently. Pause only stops new backups."),
      deleteBtn,
    ),
  );
}

export function databaseScreen(ctx: Ctx, id: string, initialTab?: "settings"): HTMLElement {
  const root = h("div", {}, spinner("Loading database…"));
  const render = ([db, backupsResult, policy]: [Database, { backups: Backup[]; nextCursor: string | null }, Policy]) => {
      const backupBtn = h("button", { class: "btn btn-primary", type: "button" }, "Back up now") as HTMLButtonElement;
      backupBtn.addEventListener("click", async () => {
        busyButton(backupBtn, true, "Queueing…");
        try {
          await api.backupNow(db.id);
          toast("Backup queued. Verification follows automatically — refresh in a moment for proof.");
          window.setTimeout(ctx.rerender, 2500);
        } catch (error) { toast(errText(error), "error"); busyButton(backupBtn, false); }
      });

      const latestRestorable = backupsResult.backups.find((b) => b.status === "succeeded");
      const restoreLatestBtn = h("button", { class: "btn btn-ghost", type: "button",
        ...(!latestRestorable || !roleAtLeast(ctx.me, "owner")
          ? { disabled: true, title: !latestRestorable ? "No successful backup to restore yet." : "Only the workspace owner can restore backups." }
          : {}) }, "Restore latest backup") as HTMLButtonElement;
      restoreLatestBtn.addEventListener("click", () => {
        if (latestRestorable) restoreDialog(latestRestorable, db, restoreLatestBtn);
      });
      const tabNames = ["Backups", "Verification", "Policy", "Settings"] as const;
      const tabBar = h("div", { class: "tabs", role: "tablist", "aria-label": "Database sections" });
      const tabBody = h("div", { role: "tabpanel" });
      const renderTab = (name: typeof tabNames[number]) => {
        for (const button of Array.from(tabBar.children)) {
          button.setAttribute("aria-selected", button.textContent === name ? "true" : "false");
        }
        tabBody.replaceChildren(
          name === "Backups" || name === "Verification"
            ? backupsTab(db, backupsResult.backups, ctx, backupsResult.nextCursor)
          : name === "Policy" ? policyTab(db, policy, ctx.rerender, ctx)
          : settingsTab(db, ctx));
      };
      for (const name of tabNames) {
        const button = h("button", { type: "button", role: "tab", "aria-selected": name === "Backups" ? "true" : "false" }, name);
        button.addEventListener("click", () => renderTab(name));
        tabBar.append(button);
      }

      const stat = (label: string, value: string, sub: string) =>
        h("div", { class: "stat-card" },
          h("p", { class: "stat-label" }, label),
          h("p", { class: "stat-value" }, value),
          h("p", { class: "stat-sub" }, sub));
      const summary = h("div", { class: "stat-grid" },
        stat("Last verified",
          db.lastVerifiedBackupAt ? relativeTime(db.lastVerifiedBackupAt) : "Not yet",
          db.lastVerifiedBackupAt ? absoluteTime(db.lastVerifiedBackupAt) : "No backup has passed verification"),
        stat("Last backup",
          db.lastBackupAt ? relativeTime(db.lastBackupAt) : "Never",
          db.lastBackupAt ? absoluteTime(db.lastBackupAt) : "First backup queued"),
        stat("Measured size", formatBytes(db.sizeBytes), `Dump ${formatDuration(db.lastDumpDurationMs)}`),
        stat("Interval", formatInterval(db.intervalMinutes), "Slows automatically for large dumps"),
      );

      root.replaceChildren(
        h("p", { style: "margin-bottom:16px" }, h("a", { class: "muted", href: "#/databases" }, "← All databases")),
        h("div", { class: "page-head" },
          h("div", {},
            h("div", { style: "display:flex;gap:14px;align-items:center;flex-wrap:wrap" },
              h("h1", { class: "page-title" }, db.name), healthBadge(db.health)),
            h("p", { class: "page-sub" },
              `${db.provider}${db.postgresVersion ? ` · Postgres ${db.postgresVersion}` : ""} · ${formatInterval(db.intervalMinutes)} · encrypted copies, restore-tested`)),
          h("div", { style: "display:flex;gap:10px;flex-wrap:wrap" }, restoreLatestBtn, backupBtn)),
        summary, tabBar, tabBody,
      );
      renderTab(initialTab === "settings" ? "Settings" : "Backups");
  };
  void swr(`database:${id}`,
    () => Promise.all([api.database(id), api.backups(id), api.policy(id)]),
    render).catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 401) { ctx.setMe(null); navigate("#/login"); return; }
      if (error instanceof ApiError && error.status === 404) {
        root.replaceChildren(emptyState("Database not found",
          "It may have been deleted, or it belongs to another workspace.",
          h("a", { class: "btn btn-primary", href: "#/databases" }, "Back to databases")));
        return;
      }
      root.replaceChildren(errorState(errText(error), ctx.rerender));
    });
  return root;
}
