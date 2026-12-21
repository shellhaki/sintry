import { api, ApiError, roleAtLeast, type StorageTarget, type TeamInvite, type TeamMember } from "./api.ts";
import type { Ctx } from "./screens.ts";
import { busyButton, emptyState, errorState, field, h, healthBadge, icon, mark, openDialog, openSheet, spinner, textInput, toast } from "./dom.ts";
import { absoluteTime, relativeTime, shortId, titleCaseRule } from "./format.ts";
import { navigate, type SettingsSection } from "./router.ts";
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
    field("Name", name),
    h("div", { class: "form-grid" },
      field("Bucket", bucket), field("Region", region)),
    field("Endpoint", endpoint),
    field("Access key ID", accessKey),
    field("Secret access key", secretKey),
    errorBox,
    h("div", { class: "dialog-actions" }, submit),
  );
  const close = openSheet({ title: "Add your own bucket",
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
      const canManage = roleAtLeast(ctx.me, "admin");
      const addBtn = h("button", { class: "btn btn-primary", type: "button",
        ...(canManage ? {} : { disabled: true, title: "Only workspace owners and admins can manage storage." }) },
        "Add your bucket") as HTMLButtonElement;
      addBtn.addEventListener("click", () => addByoDialog(ctx, addBtn));
      const managedBtn = h("button", { class: "btn btn-ghost", type: "button",
        ...(canManage ? {} : { disabled: true }) }, "Use Sintry-managed") as HTMLButtonElement;
      managedBtn.addEventListener("click", async () => {
        busyButton(managedBtn, true, "Checking…");
        try { await api.createStorageTarget({ kind: "managed" }); toast("Sintry-managed storage is ready."); ctx.rerender(); }
        catch (error) { toast(errText(error), "error"); busyButton(managedBtn, false); }
      });

      const cards = storageTargets.map((target: StorageTarget) => {
        const testBtn = h("button", { class: "btn btn-ghost btn-small", type: "button",
          ...(canManage ? {} : { disabled: true }) }, "Write test") as HTMLButtonElement;
        const deleteBtn = target.kind === "byo"
          ? h("button", { class: "btn btn-danger btn-small", type: "button",
              ...(canManage ? {} : { disabled: true }) }, "Delete") as HTMLButtonElement
          : null;
        deleteBtn?.addEventListener("click", async () => {
          busyButton(deleteBtn, true, "Deleting…");
          try {
            await api.deleteStorageTarget(target.id);
            toast("Storage target deleted.");
            ctx.rerender();
          } catch (error) { toast(errText(error), "error"); busyButton(deleteBtn, false); }
        });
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
          h("div", { style: "display:flex;gap:12px;align-items:center;flex-wrap:wrap" },
            testBtn, deleteBtn, result),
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
      const canManage = roleAtLeast(ctx.me, "admin");
      const open = alerts.filter((a) => a.status === "open" || a.status === "acknowledged");
      const resolved = alerts.filter((a) => a.status === "resolved");
      const row = (alert: typeof alerts[number]) => {
        const ackBtn = alert.status === "open" && canManage
          ? h("button", { class: "btn btn-ghost btn-small", type: "button" }, "Acknowledge") as HTMLButtonElement
          : null;
        ackBtn?.addEventListener("click", async () => {
          busyButton(ackBtn, true, "Saving…");
          try { await api.ackAlert(alert.id); toast("Alert acknowledged."); ctx.rerender(); }
          catch (error) { toast(errText(error), "error"); busyButton(ackBtn, false); }
        });
        const resolveBtn = alert.status !== "resolved" && canManage
          ? h("button", { class: "btn btn-ghost btn-small", type: "button" }, "Resolve") as HTMLButtonElement
          : null;
        resolveBtn?.addEventListener("click", async () => {
          busyButton(resolveBtn, true, "Saving…");
          try { await api.resolveAlert(alert.id); toast("Alert resolved."); ctx.rerender(); }
          catch (error) { toast(errText(error), "error"); busyButton(resolveBtn, false); }
        });
        return h("div", { class: "attention-row" },
        mark(32, alert.status === "open" ? "failing" : "healthy"),
        h("div", { class: "grow" },
          h("a", { class: "row-link", href: `#/databases/${alert.databaseId}` }, alert.databaseName),
          h("div", { class: "db-meta" }, alert.message ?? titleCaseRule(alert.rule))),
        h("span", { class: `pill ${alert.status === "resolved" ? "pill-ok" : "pill-bad"}` }, alert.status),
        h("span", { class: "mono muted", title: absoluteTime(alert.openedAt) },
          alert.status === "resolved" ? `resolved ${relativeTime(alert.resolvedAt)}` : `opened ${relativeTime(alert.openedAt)}`),
        ackBtn, resolveBtn,
        );
      };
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
    field("Endpoint URL", webhookUrl, "HTTPS only. Events are signed."),
    secretBox,
    h("div", { class: "sheet-actions" }, webhookAdd));
  openSheet({ title: "Add a webhook",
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

const AUDIT_LABELS: Record<string, string> = {
  "database.connected": "Database connected",
  "database.deleted": "Database removed",
  "database.backup_requested": "Backup requested",
  "backup.downloaded": "Backup downloaded",
  "backup.restore_requested": "Restore requested",
  "backup.restored": "Backup restored",
  "team.invited": "Teammate invited",
  "team.invite_revoked": "Invite revoked",
  "team.member_removed": "Member removed",
  "team.joined": "Teammate joined",
  "auth.login": "Signed in",
  "auth.login_failed": "Failed sign-in attempt",
  "auth.logout": "Signed out",
  "org.renamed": "Workspace renamed",
  "database.updated": "Database updated",
  "database.policy_updated": "Backup policy updated",
  "database.connection_rotated": "Connection string rotated",
  "storage.created": "Storage target added",
  "storage.updated": "Storage target updated",
  "storage.deleted": "Storage target deleted",
  "storage.tested": "Storage write test passed",
  "storage.test_failed": "Storage write test failed",
  "webhook.created": "Webhook added",
  "webhook.deleted": "Webhook deleted",
  "webhook.tested": "Webhook test sent",
  "alert.acknowledged": "Alert acknowledged",
  "alert.resolved": "Alert resolved",
  "backup.pruned": "Backup pruned by retention",
  "backup.manifest_downloaded": "Backup manifest downloaded",
  "backup.restore_failed": "Restore failed",
};

export function settingsScreen(ctx: Ctx, section: SettingsSection = "preferences"): HTMLElement {
  const root = h("div", {}, spinner("Loading settings…"));
  const render = ({ webhooks, auditEvents, auditNextCursor, members, invites }: {
    webhooks: Awaited<ReturnType<typeof api.webhooks>>["webhooks"];
    auditEvents: Awaited<ReturnType<typeof api.auditEvents>>["auditEvents"];
    auditNextCursor: string | null;
    members: TeamMember[];
    invites: TeamInvite[];
  }) => {
      const canManage = ctx.me.user.role === "owner" || ctx.me.user.role === "admin";

      const openOrgRename = (invoker: HTMLElement) => {
        const orgName = textInput({ id: "org-name", value: ctx.me.org.name, maxlength: 120, required: true });
        const orgSave = h("button", { class: "btn btn-primary", type: "submit" }, "Save name") as HTMLButtonElement;
        const form = h("form", { novalidate: true },
          field("Workspace name", orgName),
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

      const openUsername = (invoker: HTMLElement) => {
        const nameInput = textInput({ id: "me-name",
          value: ctx.me.user.name ?? "", maxlength: 80, required: true,
          placeholder: "Your name" });
        const save = h("button", { class: "btn btn-primary", type: "submit" }, "Save") as HTMLButtonElement;
        const form = h("form", { novalidate: true },
          field("Username", nameInput),
          h("div", { class: "sheet-actions" }, save));
        const close = openSheet({ title: "Username", body: form, variant: "modal", invoker });
        form.addEventListener("submit", async (event) => {
          event.preventDefault();
          if (!nameInput.value.trim()) { toast("Username cannot be empty.", "error"); nameInput.focus(); return; }
          busyButton(save, true, "Saving…");
          try {
            const me = await api.patchMe(nameInput.value.trim());
            ctx.setMe(me);
            close();
            toast("Username saved.");
            ctx.rerender();
          } catch (error) { toast(errText(error), "error"); busyButton(save, false); }
        });
      };

      const openInvite = (invoker: HTMLElement) => {
        const email = textInput({ id: "invite-email", type: "email",
          placeholder: "teammate@example.com", autocomplete: "off", required: true });
        const role = h("select", { class: "input", id: "invite-role", "aria-label": "Role" },
          h("option", { value: "member" }, "Member"),
          ...(ctx.me.user.role === "owner"
            ? [h("option", { value: "admin" }, "Admin")] : [])) as HTMLSelectElement;
        const submit = h("button", { class: "btn btn-primary", type: "submit" },
          "Send invite") as HTMLButtonElement;
        const form = h("form", { novalidate: true },
          field("Email", email, "They sign in with this email to join."),
          field("Role", role),
          h("div", { class: "sheet-actions" }, submit));
        const close = openSheet({ title: "Invite a teammate", body: form, variant: "modal", invoker });
        form.addEventListener("submit", async (event) => {
          event.preventDefault();
          if (!email.value.trim().includes("@")) {
            toast("Enter a valid email address.", "error"); email.focus(); return;
          }
          busyButton(submit, true, "Inviting…");
          try {
            const result = await api.inviteMember(email.value.trim(),
              role.value as "admin" | "member");
            close();
            toast(result.emailSent
              ? `Invite sent to ${result.invite.email}.`
              : `Invite created for ${result.invite.email}. Email is not configured, so tell them to sign in with that address.`);
            ctx.rerender();
          } catch (error) { toast(errText(error), "error"); busyButton(submit, false); }
        });
      };

      const addWebhookBtn = h("button", { class: "btn btn-primary", type: "button",
        ...(canManage ? {} : { disabled: true, title: "Only workspace owners and admins can manage webhooks." }) },
        icon("plus", 15), "Add webhook") as HTMLButtonElement;
      addWebhookBtn.addEventListener("click", () => openWebhookModal(ctx, addWebhookBtn));

      const webhookRows = webhooks.map((webhook) => {
        const del = h("button", { class: "btn btn-danger btn-small", type: "button",
          ...(canManage ? {} : { disabled: true }),
          "aria-label": `Delete webhook ${webhook.url}` }, "Delete") as HTMLButtonElement;
        const test = h("button", { class: "btn btn-ghost btn-small", type: "button",
          ...(canManage ? {} : { disabled: true }) }, "Test") as HTMLButtonElement;
        test.addEventListener("click", async () => {
          busyButton(test, true, "Sending…");
          try { await api.testWebhook(webhook.id); toast("Test delivery accepted."); ctx.rerender(); }
          catch (error) { toast(errText(error), "error"); busyButton(test, false); }
        });
        del.addEventListener("click", async () => {
          busyButton(del, true, "Deleting…");
          try { await api.deleteWebhook(webhook.id); toast("Webhook deleted."); ctx.rerender(); }
          catch (error) { toast(errText(error), "error"); busyButton(del, false); }
        });
        return h("div", { class: "attention-row" },
          h("div", { class: "grow" },
            h("div", { class: "mono", style: "overflow-wrap:anywhere" }, webhook.url),
            h("div", { class: "db-meta" },
              `added ${relativeTime(webhook.createdAt)} · ${shortId(webhook.id)}` +
              (webhook.lastError ? ` · last error: ${webhook.lastError}` : ""))),
          test, del);
      });

      const inviteBtn = h("button", { class: "btn btn-primary", type: "button" },
        icon("plus", 15), "Invite member");
      inviteBtn.addEventListener("click", () => openInvite(inviteBtn));

      const memberRows = members.map((member) => {
        const canRemove = canManage && !member.isYou && member.role !== "owner"
          && (member.role !== "admin" || ctx.me.user.role === "owner");
        const remove = h("button", { class: "btn btn-danger btn-small", type: "button",
          "aria-label": `Remove ${member.email}` }, "Remove") as HTMLButtonElement;
        remove.addEventListener("click", async () => {
          busyButton(remove, true, "Removing…");
          try { await api.removeMember(member.id); toast(`${member.email} removed.`); ctx.rerender(); }
          catch (error) { toast(errText(error), "error"); busyButton(remove, false); }
        });
        return h("tr", {},
          h("td", { class: "cell-main" },
            h("b", {}, member.name || member.email.split("@")[0] || member.email),
            member.isYou ? h("span", { class: "pill pill-ok", style: "margin-left:8px" }, "You") : null,
            h("div", { class: "db-meta" }, member.email)),
          h("td", { "data-label": "Role" },
            h("span", { class: "pill" }, member.role)),
          h("td", { class: "num", "data-label": "Last sign-in",
            title: absoluteTime(member.lastLoginAt) },
            member.lastLoginAt ? relativeTime(member.lastLoginAt) : "never"),
          h("td", { class: "num", "data-label": "Action" }, canRemove ? remove : null));
      });

      const inviteRows = invites.map((invite) => {
        const revoke = h("button", { class: "btn btn-ghost btn-small", type: "button",
          "aria-label": `Revoke invite for ${invite.email}` }, "Revoke") as HTMLButtonElement;
        revoke.addEventListener("click", async () => {
          busyButton(revoke, true, "Revoking…");
          try { await api.revokeInvite(invite.id); toast("Invite revoked."); ctx.rerender(); }
          catch (error) { toast(errText(error), "error"); busyButton(revoke, false); }
        });
        return h("tr", {},
          h("td", { class: "cell-main" },
            h("b", {}, invite.email),
            h("span", { class: "pill pill-warn", style: "margin-left:8px" }, "Pending"),
            h("div", { class: "db-meta" },
              `invited ${relativeTime(invite.createdAt)} · expires ${absoluteTime(invite.expiresAt)}`)),
          h("td", { "data-label": "Role" }, h("span", { class: "pill" }, invite.role)),
          h("td", { class: "num", "data-label": "Last sign-in" }, "—"),
          h("td", { class: "num", "data-label": "Action" },
            canManage && (invite.role !== "admin" || ctx.me.user.role === "owner")
              ? revoke : null));
      });

      const auditRowFor = (event: typeof auditEvents[number]) => h("tr", {},
        h("td", { class: "cell-main" },
          h("b", {}, AUDIT_LABELS[event.action]
            ?? titleCaseRule(event.action.replaceAll(".", "_"))),
          h("div", { class: "db-meta" },
            [event.actorEmail, event.targetType,
             event.targetId ? shortId(event.targetId) : null]
              .filter(Boolean).join(" · ") || "—")),
        h("td", { class: "num", "data-label": "When", title: absoluteTime(event.createdAt) },
          relativeTime(event.createdAt)),
      );
      const auditTbody = h("tbody", {}, ...auditEvents.map(auditRowFor));
      const auditMore = auditNextCursor
        ? h("button", { class: "btn btn-ghost btn-small", type: "button" },
            "Load older events") as HTMLButtonElement
        : null;
      if (auditMore) {
        let cursor: string | null = auditNextCursor;
        auditMore.addEventListener("click", async () => {
          if (!cursor) return;
          busyButton(auditMore, true, "Loading…");
          try {
            const page = await api.auditEvents(100, cursor);
            auditTbody.append(...page.auditEvents.map(auditRowFor));
            cursor = page.nextCursor;
            if (!cursor) auditMore.remove();
            else busyButton(auditMore, false);
          } catch (error) { toast(errText(error), "error"); busyButton(auditMore, false); }
        });
      }

      const prefRow = (label: string, help: string | null, control: HTMLElement) =>
        h("div", { class: "pref-row" },
          h("div", { class: "pref-label" }, h("p", {}, label),
            help ? h("p", { class: "pref-help" }, help) : null),
          h("div", { class: "pref-control" }, control));
      const emailInput = textInput({ id: "pref-email", value: ctx.me.user.email, disabled: true });
      const roleInput = textInput({ id: "pref-role", value: ctx.me.user.role, disabled: true });


      root.replaceChildren(
        h("div", { class: "prefs" },
          h("h1", { class: "page-title page-title-lg", id: "preferences" }, "Preferences"),
          h("p", { class: "page-sub" },
            "Manage your account profile, connections, and dashboard experience."),
          h("h2", { class: "prefs-h2" }, "Profile information"),
          h("div", { class: "pref-card" },
            prefRow("Primary email", "Used for account notifications", emailInput),
            prefRow("Username", "Shown to your team",
              (() => { const b = h("button", { class: "btn btn-ghost btn-small", type: "button" },
                  ctx.me.user.name || "Set username", " · Edit");
                b.addEventListener("click", () => openUsername(b)); return b; })()),
            prefRow("Role", null, roleInput),
            prefRow("Workspace name", "Shown in the workspace switcher",
              (() => { const isOwner = ctx.me.user.role === "owner";
                const b = h("button", { class: "btn btn-ghost btn-small", type: "button",
                  ...(isOwner ? {} : { disabled: true, title: "Only the workspace owner can rename the workspace." }) },
                  ctx.me.org.name, isOwner ? " · Rename" : "") as HTMLButtonElement;
                if (isOwner) b.addEventListener("click", () => openOrgRename(b));
                return b; })()),
          ),
          h("div", { style: "display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap" },
            h("h2", { class: "prefs-h2", id: "team" }, "Team"),
            canManage ? inviteBtn : null),
          h("p", { class: "page-sub" },
            "People who can see this workspace. Invites join by signing in with their email."),
          h("div", { class: "ledger", style: "margin-top:16px" },
            h("table", {},
              h("caption", { class: "sr-only" }, "Team members and pending invites"),
              h("thead", {}, h("tr", {},
                h("th", { scope: "col" }, "Member"),
                h("th", { scope: "col" }, "Role"),
                h("th", { scope: "col", class: "num" }, "Last sign-in"),
                h("th", { scope: "col", class: "num" }, ""))),
              h("tbody", {}, ...memberRows, ...inviteRows))),
          h("h2", { class: "prefs-h2", id: "connections" }, "Connections"),
          h("p", { class: "page-sub" }, "Connect Sintry alerts with other services."),
          h("div", { class: "panel", style: "margin-top:16px" },
            h("div", { style: "display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap" },
              h("h3", { class: "section-title" }, "Alert webhooks"), addWebhookBtn),
            webhooks.length
              ? h("div", { class: "ledger", style: "margin-top:20px" }, ...webhookRows)
              : h("p", { class: "muted", style: "margin-top:16px" }, "No webhooks yet. Alerts still arrive by email.")),
          h("h2", { class: "prefs-h2", id: "audit" }, "Audit log"),
          h("p", { class: "page-sub" }, "Activity, newest first."),
          auditEvents.length
            ? h("div", { class: "ledger", style: "margin-top:16px" },
                h("table", {},
                  h("caption", { class: "sr-only" }, "Audit events, newest first"),
                  h("thead", {}, h("tr", {},
                    h("th", { scope: "col" }, "Event"),
                    h("th", { scope: "col", class: "num" }, "When"))),
                  auditTbody),
                auditMore ? h("div", { style: "padding:14px" }, auditMore) : null)
            : emptyState("Nothing audited yet",
                "Connecting a database, downloading a backup, and requesting a restore all land here."),
          h("dl", { class: "kv", style: "margin-top:28px" },
            h("dt", {}, "Workspace ID"), h("dd", { class: "mono" }, ctx.me.org.id)),
        ),
      );
      if (section !== "preferences") {
        requestAnimationFrame(() => {
          document.getElementById(section)?.scrollIntoView({ block: "start" });
        });
      }
  };
  void swr("settings", async () => {
      const [{ webhooks }, audit, team] = await Promise.all([
        api.webhooks(), api.auditEvents(100), api.team(),
      ]);
      return {
        webhooks, auditEvents: audit.auditEvents,
        auditNextCursor: audit.nextCursor,
        members: team.members, invites: team.invites,
      };
    }, render).catch((error: unknown) => guard(ctx, error, root));
  return root;
}

export { healthBadge };
