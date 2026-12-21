import { api, ApiError, type StorageTarget } from "./api.ts";
import type { Ctx } from "./screens.ts";
import { busyButton, emptyState, errorState, field, h, healthBadge, icon, mark, openDialog, openSheet, spinner, textInput, toast } from "./dom.ts";
import { absoluteTime, relativeTime, shortId, titleCaseRule } from "./format.ts";
import { navigate } from "./router.ts";
import { swr } from "./cache.ts";

function errText(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}
function guard(ctx: Ctx, error: unknown, root: HTMLElement): boolean {
  if (error instanceof ApiError && error.status === 401) { ctx.setMe(null); navigate("#/login"); return true; }
  root.replaceChildren(errorState(errText(error), ctx.rerender));
  return true;
}

/* ---------------- storage ---------------- */

function addByoDialog(ctx: Ctx, invoker: HTMLElement): void {
  const name = textInput({ id: "st-name", placeholder: "my-backups-bucket", autocomplete: "off" });
  const bucket = textInput({ id: "st-bucket", placeholder: "sintry-backups", autocomplete: "off", required: true });
  const endpoint = textInput({ id: "st-endpoint", class: "input input-mono", placeholder: "https://s3.eu-west-1.amazonaws.com", autocomplete: "off", required: true });
  const region = textInput({ id: "st-region", placeholder: "eu-west-1", autocomplete: "off" });
  const accessKey = textInput({ id: "st-ak", class: "input input-mono", autocomplete: "off", required: true });
  const secretKey = textInput({ id: "st-sk", class: "input input-mono", type: "password", autocomplete: "new-password", required: true });
  const errorBox = h("div", {});
  const submit = h("button", { class: "btn btn-primary", type: "submit" }, "Add bucket") as HTMLButtonElement;
  const form = h("form", { class: "dialog-body", novalidate: true },
    h("p", { class: "muted", style: "margin-bottom:18px" },
      "Any S3-compatible bucket: AWS S3, Cloudflare R2, Backblaze B2, MinIO. Use write-only credentials scoped to this bucket where your provider allows it. Credentials are envelope-encrypted and never shown again."),
    field("Name", name, "Defaults to the bucket name."),
    h("div", { class: "form-grid" },
      field("Bucket", bucket), field("Region", region, "Optional for some providers.")),
    field("Endpoint", endpoint),
    field("Access key ID", accessKey),
    field("Secret access key", secretKey),
    errorBox,
    h("div", { class: "dialog-actions" }, submit),
  );
  const close = openSheet({ title: "Add your own bucket",
    subtitle: "Encrypted copies land here — storage you control, independent of your provider.",
    body: form, variant: "drawer", invoker });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.replaceChildren();
    if (!bucket.value.trim() || !endpoint.value.trim() || !accessKey.value || !secretKey.value) {
      errorBox.replaceChildren(h("div", { class: "notice notice-bad", role: "alert" },
        h("p", {}, "Bucket, endpoint, and both credentials are required.")));
      return;
    }
    busyButton(submit, true, "Adding…");
    try {
      const created = await api.createStorageTarget({
        kind: "byo",
        ...(name.value.trim() ? { name: name.value.trim() } : {}),
        bucket: bucket.value.trim(),
        endpoint: endpoint.value.trim(),
        ...(region.value.trim() ? { region: region.value.trim() } : {}),
        accessKeyId: accessKey.value,
        secretAccessKey: secretKey.value,
      });
      secretKey.value = ""; accessKey.value = "";
      close();
      toast(`${created.name} added. Run the write test before a backup depends on it.`);
      ctx.rerender();
    } catch (error) {
      errorBox.replaceChildren(h("div", { class: "notice notice-bad", role: "alert" }, h("p", {}, errText(error))));
      busyButton(submit, false);
    }
  });
}

export function storageScreen(ctx: Ctx): HTMLElement {
  const root = h("div", {}, spinner("Loading storage targets…"));
  const render = (storageTargets: StorageTarget[]) => {
      const addBtn = h("button", { class: "btn btn-primary", type: "button" }, "Add your bucket");
      addBtn.addEventListener("click", () => addByoDialog(ctx, addBtn));
      const managedBtn = h("button", { class: "btn btn-ghost", type: "button" }, "Use Sintry-managed") as HTMLButtonElement;
      managedBtn.addEventListener("click", async () => {
        busyButton(managedBtn, true, "Checking…");
        try { await api.createStorageTarget({ kind: "managed" }); toast("Sintry-managed storage is ready."); ctx.rerender(); }
        catch (error) { toast(errText(error), "error"); busyButton(managedBtn, false); }
      });

      const cards = storageTargets.map((target: StorageTarget) => {
        const testBtn = h("button", { class: "btn btn-ghost btn-small", type: "button" }, "Write test") as HTMLButtonElement;
        const result = h("span", { class: "muted", role: "status" });
        testBtn.addEventListener("click", async () => {
          busyButton(testBtn, true, "Writing…");
          result.textContent = "";
          try {
            const outcome = await api.testStorageTarget(target.id);
            result.replaceChildren(h("span", { class: "pill pill-ok" }, "write test passed"));
            toast(outcome.message);
          } catch (error) {
            result.replaceChildren(h("span", { class: "pill pill-bad" }, "write test failed"));
            toast(errText(error), "error");
          } finally { busyButton(testBtn, false); }
        });
        return h("div", { class: "panel" },
          h("div", { style: "display:flex;gap:14px;align-items:flex-start;flex-wrap:wrap" },
            mark(36, target.kind === "managed" ? "healthy" : "pending"),
            h("div", { style: "flex:1;min-width:220px" },
              h("h3", { class: "section-title" }, target.name),
              h("p", { class: "db-meta" },
                target.kind === "managed"
                  ? "Sintry-managed storage. Copies are encrypted before they land."
                  : "Your bucket. Sintry writes encrypted objects only; you keep the keys to the bucket."),
            ),
            h("span", { class: "pill" }, target.kind === "managed" ? "managed" : "bring your own"),
          ),
          h("dl", { class: "kv", style: "margin:20px 0" },
            h("dt", {}, "Bucket"), h("dd", { class: "mono" }, target.bucket ?? "—"),
            h("dt", {}, "Endpoint"), h("dd", { class: "mono" }, target.endpoint ?? "—"),
            h("dt", {}, "Region"), h("dd", { class: "mono" }, target.region ?? "—"),
            h("dt", {}, "Target ID"), h("dd", { class: "mono" }, shortId(target.id)),
          ),
          h("div", { style: "display:flex;gap:12px;align-items:center;flex-wrap:wrap" }, testBtn, result),
        );
      });

      root.replaceChildren(
        h("div", { class: "page-head" },
          h("div", {},
            h("h1", { class: "page-title" }, "Storage"),
            h("p", { class: "page-sub" }, "Encrypted copies land here. Provider-independent by design: if Sintry disappeared tomorrow, your backups in your bucket would not.")),
          h("div", { style: "display:flex;gap:10px;flex-wrap:wrap" }, managedBtn, addBtn)),
        storageTargets.length
          ? h("div", { class: "grid-2" }, ...cards)
          : emptyState("No storage target yet",
              "Add your own S3-compatible bucket, or use Sintry-managed storage if this deployment offers it. A backup needs somewhere encrypted to land.",
              addBtn),
      );
  };
  void swr("storage", () => api.storageTargets().then((r) => r.storageTargets), render)
    .catch((error: unknown) => guard(ctx, error, root));
  return root;
}

/* ---------------- alerts ---------------- */

export function alertsScreen(ctx: Ctx): HTMLElement {
  const root = h("div", {}, spinner("Loading alerts…"));
  const render = (alerts: Awaited<ReturnType<typeof api.alerts>>["alerts"]) => {
      const open = alerts.filter((a) => a.status === "open");
      const resolved = alerts.filter((a) => a.status !== "open");
      const row = (alert: typeof alerts[number]) => h("div", { class: "attention-row" },
        mark(32, alert.status === "open" ? "failing" : "healthy"),
        h("div", { class: "grow" },
          h("a", { class: "row-link", href: `#/databases/${alert.databaseId}` }, alert.databaseName),
          h("div", { class: "db-meta" }, alert.message ?? titleCaseRule(alert.rule))),
        h("span", { class: `pill ${alert.status === "open" ? "pill-bad" : "pill-ok"}` }, alert.status),
        h("span", { class: "mono muted", title: absoluteTime(alert.openedAt) },
          alert.status === "open" ? `opened ${relativeTime(alert.openedAt)}` : `resolved ${relativeTime(alert.resolvedAt)}`),
      );
      root.replaceChildren(
        h("div", { class: "page-head" },
          h("div", {},
            h("h1", { class: "page-title" }, "Alerts"),
            h("p", { class: "page-sub" }, "Fired when a backup fails after retries, verification fails, a copy goes overdue, size drops sharply, or a connection breaks. Delivered by email and signed webhooks."))),
        alerts.length === 0
          ? emptyState("No alerts. Quiet is good.",
              "When something breaks, it lands here with the rule that fired and a link to the database. Add a webhook in Settings to get alerted where your team already looks.",
              (() => { const b = h("button", { class: "btn btn-ghost", type: "button" }, "Add a webhook");
                b.addEventListener("click", () => openWebhookModal(ctx, b)); return b; })())
          : h("div", {},
              open.length ? h("section", { class: "section", style: "margin-top:0" },
                h("div", { class: "section-head" }, h("h2", { class: "section-title" }, "Open"),
                  h("span", { class: "eyebrow" }, `${open.length}`)),
                h("div", { class: "attention attention-bad" }, ...open.map(row))) : null,
              resolved.length ? h("section", { class: "section" },
                h("div", { class: "section-head" }, h("h2", { class: "section-title" }, "Resolved"),
                  h("span", { class: "eyebrow" }, `${resolved.length}`)),
                h("div", { class: "ledger" }, ...resolved.map(row))) : null,
            ),
      );
  };
  void swr("alerts", () => api.alerts().then((r) => r.alerts), render)
    .catch((error: unknown) => guard(ctx, error, root));
  return root;
}

/* ---------------- settings: org, webhooks, audit ---------------- */


/** Add-webhook modal: short form, secret shown once inside the modal. */
export function openWebhookModal(ctx: Ctx, invoker?: HTMLElement): void {
  const webhookUrl = textInput({ id: "wh-url", class: "input input-mono",
    placeholder: "https://hooks.example.com/sintry", autocomplete: "off" });
  const webhookAdd = h("button", { class: "btn btn-primary", type: "submit" }, "Add webhook") as HTMLButtonElement;
  const secretBox = h("div", { "aria-live": "polite" });
  const form = h("form", { novalidate: true },
    field("Endpoint URL", webhookUrl,
      "HTTPS only. Alert events are signed; verify the signature with the secret shown once after adding."),
    secretBox,
    h("div", { class: "sheet-actions" }, webhookAdd));
  openSheet({ title: "Add a webhook",
    subtitle: "Get paged where your team already looks when a backup or proof fails.",
    body: form, variant: "modal", ...(invoker ? { invoker } : {}) });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!webhookUrl.value.trim().startsWith("https://")) {
      toast("Webhook URLs must use https.", "error"); webhookUrl.focus(); return;
    }
    busyButton(webhookAdd, true, "Adding…");
    try {
      const created = await api.createWebhook(webhookUrl.value.trim());
      webhookUrl.value = "";
      const copyBtn = h("button", { class: "btn btn-ghost btn-small", type: "button" }, "Copy secret");
      copyBtn.addEventListener("click", async () => {
        await navigator.clipboard.writeText(created.secret).catch(() => undefined);
        toast("Secret copied. Store it in your secrets manager.");
      });
      secretBox.replaceChildren(h("div", { class: "notice notice-ok" },
        h("p", { class: "notice-title" }, "Webhook added. Copy the signing secret now — it is shown once."),
        h("div", { class: "secret-box", style: "margin-top:10px" },
          h("code", { class: "inline" }, created.secret), copyBtn)));
      toast("Webhook added.");
      webhookAdd.textContent = "Done";
      window.setTimeout(ctx.rerender, 6000);
    } catch (error) { toast(errText(error), "error"); }
    finally { busyButton(webhookAdd, false); }
  });
}

export function settingsScreen(ctx: Ctx): HTMLElement {
  const root = h("div", {}, spinner("Loading settings…"));
  const render = ({ webhooks, auditEvents }: {
    webhooks: Awaited<ReturnType<typeof api.webhooks>>["webhooks"];
    auditEvents: Awaited<ReturnType<typeof api.auditEvents>>["auditEvents"];
  }) => {

      const openOrgRename = (invoker: HTMLElement) => {
        const orgName = textInput({ id: "org-name", value: ctx.me.org.name, maxlength: 120, required: true });
        const orgSave = h("button", { class: "btn btn-primary", type: "submit" }, "Save name") as HTMLButtonElement;
        const form = h("form", { novalidate: true },
          field("Workspace name", orgName, "Shown in the workspace switcher."),
          h("div", { class: "sheet-actions" }, orgSave));
        const close = openSheet({ title: "Rename workspace", body: form, variant: "modal", invoker });
        form.addEventListener("submit", async (event) => {
          event.preventDefault();
          if (!orgName.value.trim()) { toast("Workspace name cannot be empty.", "error"); orgName.focus(); return; }
          busyButton(orgSave, true, "Saving…");
          try {
            const org = await api.patchOrg(orgName.value.trim());
            ctx.setMe({ ...ctx.me, org });
            close();
            toast("Workspace renamed.");
            ctx.rerender();
          } catch (error) { toast(errText(error), "error"); busyButton(orgSave, false); }
        });
      };

      const addWebhookBtn = h("button", { class: "btn btn-primary", type: "button" },
        icon("plus", 15), "Add webhook");
      addWebhookBtn.addEventListener("click", () => openWebhookModal(ctx, addWebhookBtn));

      const webhookRows = webhooks.map((webhook) => {
        const del = h("button", { class: "btn btn-danger btn-small", type: "button",
          "aria-label": `Delete webhook ${webhook.url}` }, "Delete") as HTMLButtonElement;
        del.addEventListener("click", async () => {
          busyButton(del, true, "Deleting…");
          try { await api.deleteWebhook(webhook.id); toast("Webhook deleted."); ctx.rerender(); }
          catch (error) { toast(errText(error), "error"); busyButton(del, false); }
        });
        return h("div", { class: "attention-row" },
          h("div", { class: "grow" },
            h("div", { class: "mono", style: "overflow-wrap:anywhere" }, webhook.url),
            h("div", { class: "db-meta" }, `added ${relativeTime(webhook.createdAt)} · ${shortId(webhook.id)}`)),
          del);
      });

      const auditRows = auditEvents.map((event) => h("tr", {},
        h("td", { class: "cell-main" },
          h("b", {}, titleCaseRule(event.action.replace(".", "_"))),
          h("div", { class: "db-meta mono" },
            `${event.targetType ?? "—"}${event.targetId ? ` · ${shortId(event.targetId)}` : ""}${event.ip ? ` · ${event.ip}` : ""}`)),
        h("td", { class: "num", "data-label": "When", title: absoluteTime(event.createdAt) },
          relativeTime(event.createdAt)),
      ));

      const prefRow = (label: string, help: string | null, control: HTMLElement) =>
        h("div", { class: "pref-row" },
          h("div", { class: "pref-label" }, h("p", {}, label),
            help ? h("p", { class: "pref-help" }, help) : null),
          h("div", { class: "pref-control" }, control));
      const emailInput = textInput({ id: "pref-email", value: ctx.me.user.email, disabled: true });
      const usernameInput = textInput({ id: "pref-username",
        value: ctx.me.user.email.split("@")[0] ?? "", disabled: true });
      const roleInput = textInput({ id: "pref-role", value: ctx.me.user.role, disabled: true });

      const inviteBtn = h("button", { class: "btn btn-primary", type: "button" },
        icon("users", 15), "Invite members");
      inviteBtn.addEventListener("click", () =>
        toast("Workspace invites are not open yet — you are the only member.", "error"));

      root.replaceChildren(
        h("div", { class: "prefs" },
          h("h1", { class: "page-title page-title-lg", id: "preferences" }, "Preferences"),
          h("p", { class: "page-sub" },
            "Manage your account profile, connections, and dashboard experience."),
          h("h2", { class: "prefs-h2" }, "Profile information"),
          h("div", { class: "pref-card" },
            prefRow("Primary email", "Used for account notifications", emailInput),
            prefRow("Username", "Display name used across dashboard", usernameInput),
            prefRow("Role", null, roleInput),
            prefRow("Workspace name", "Shown in the workspace switcher",
              (() => { const b = h("button", { class: "btn btn-ghost btn-small", type: "button" },
                  ctx.me.org.name, " · Rename");
                b.addEventListener("click", () => openOrgRename(b)); return b; })()),
          ),
          h("h2", { class: "prefs-h2", id: "members" }, "Members and invitations"),
          h("div", { class: "toolbar" },
            h("select", { class: "input toolbar-select", "aria-label": "MFA status" },
              h("option", {}, "MFA status")),
            h("select", { class: "input toolbar-select", "aria-label": "Roles" },
              h("option", {}, "Roles"), h("option", {}, ctx.me.user.role)),
            h("div", { class: "toolbar-right" },
              h("a", { class: "btn btn-ghost", href: "#/welcome" }, icon("book", 15), "Docs"),
              inviteBtn)),
          h("div", { class: "ledger" },
            h("table", {},
              h("caption", { class: "sr-only" }, "Workspace members" ),
              h("thead", {}, h("tr", {},
                h("th", { scope: "col" }, "Member"),
                h("th", { scope: "col" }, "MFA"),
                h("th", { scope: "col" }, "Role"),
                h("th", { scope: "col", class: "num" }, ""))),
              h("tbody", {}, h("tr", {},
                h("td", { class: "cell-main" },
                  h("span", { class: "member-email" }, ctx.me.user.email),
                  h("span", { class: "you-badge" }, "YOU")),
                h("td", { "data-label": "MFA" }, h("span", { class: "muted" }, "×")),
                h("td", { "data-label": "Role" },
                  ctx.me.user.role.charAt(0).toUpperCase() + ctx.me.user.role.slice(1)),
                h("td", { class: "num" },
                  h("button", { class: "btn btn-ghost btn-small", type: "button", disabled: true,
                    title: "The workspace owner cannot leave" }, "Leave team")))))),
          h("h2", { class: "prefs-h2", id: "connections" }, "Connections"),
          h("p", { class: "page-sub" }, "Connect Sintry alerts with other services."),
          h("div", { class: "panel", style: "margin-top:16px" },
            h("div", { style: "display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap" },
              h("h3", { class: "section-title" }, "Alert webhooks"), addWebhookBtn),
            webhooks.length
              ? h("div", { class: "ledger", style: "margin-top:20px" }, ...webhookRows)
              : h("p", { class: "muted", style: "margin-top:16px" }, "No webhooks yet. Alerts still arrive by email.")),
          h("h2", { class: "prefs-h2", id: "audit" }, "Audit log"),
          h("p", { class: "page-sub" }, "Connects, downloads, and restores, newest first."),
          auditEvents.length
            ? h("div", { class: "ledger", style: "margin-top:16px" },
                h("table", {},
                  h("caption", { class: "sr-only" }, "Audit events, newest first"),
                  h("thead", {}, h("tr", {},
                    h("th", { scope: "col" }, "Event"),
                    h("th", { scope: "col", class: "num" }, "When"))),
                  h("tbody", {}, ...auditRows)))
            : emptyState("Nothing audited yet",
                "Connecting a database, downloading a backup, and requesting a restore all land here."),
          h("dl", { class: "kv", style: "margin-top:28px" },
            h("dt", {}, "Workspace ID"), h("dd", { class: "mono" }, ctx.me.org.id),
            h("dt", {}, "Plan"), h("dd", {}, ctx.me.org.plan)),
        ),
      );
  };
  void swr("settings", async () => {
      const [{ webhooks }, { auditEvents }] = await Promise.all([api.webhooks(), api.auditEvents(100)]);
      return { webhooks, auditEvents };
    }, render).catch((error: unknown) => guard(ctx, error, root));
  return root;
}

export { healthBadge };
