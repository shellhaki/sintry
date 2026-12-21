import { api, type Me } from "./api.ts";
import { emptyState, h, icon, mark, spinner, toast } from "./dom.ts";
import { filterPalette } from "./palette.ts";
import { databaseScreen } from "./detail.ts";
import { connectScreen, loginScreen, overviewScreen, type Ctx } from "./screens.ts";
import { alertsScreen, settingsScreen, storageScreen } from "./settings.ts";
import { landingScreen } from "./landing.ts";
import { navigate, parseRoute, resolveRoute, type Route } from "./router.ts";
import { prefetch } from "./cache.ts";

const root = document.getElementById("app");
if (!root) throw new Error("missing #app");

let me: Me | null = null;
let meChecked = false;

const ctx: Ctx = {
  get me() {
    if (!me) throw new Error("not signed in");
    return me;
  },
  setMe(next: Me | null) { me = next; meChecked = true; },
  rerender() { render(); },
};

const NAV: Array<{ path: string; label: string; icon: "database" | "storage" | "bell" | "settings"; routes: Route["name"][] }> = [
  { path: "#/", label: "Databases", icon: "database", routes: ["overview", "database", "connect"] },
  { path: "#/storage", label: "Storage", icon: "storage", routes: ["storage"] },
  { path: "#/alerts", label: "Alerts", icon: "bell", routes: ["alerts"] },
  { path: "#/settings", label: "Settings", icon: "settings", routes: ["settings"] },
];

const CRUMBS: Record<Route["name"], string> = {
  overview: "Databases", connect: "Connect database", database: "Database",
  storage: "Storage", alerts: "Alerts", settings: "Settings",
  login: "Sign in", landing: "Welcome", "not-found": "Not found",
};

function openPalette(): void {
  const input = h("input", { class: "palette-input", type: "text", placeholder: "Jump to…",
    "aria-label": "Command palette search", autocomplete: "off" }) as HTMLInputElement;
  const list = h("div", { class: "palette-list", role: "listbox", "aria-label": "Destinations" });
  const dialog = h("dialog", { class: "dialog palette", "aria-label": "Command palette" }) as HTMLDialogElement;
  const close = () => { dialog.close(); dialog.remove(); };
  const draw = () => {
    const items = filterPalette(input.value);
    list.replaceChildren(...(items.length === 0
      ? [h("p", { class: "palette-empty" }, "Nothing matches.")]
      : items.map((item, index) => {
          const row = h("button", { class: `palette-item${index === 0 ? " palette-item-on" : ""}`,
            type: "button", role: "option" },
            h("span", { class: "palette-label" }, item.label),
            h("span", { class: "palette-hint" }, item.hint));
          row.addEventListener("click", () => { close(); navigate(item.path); });
          return row;
        })));
  };
  input.addEventListener("input", draw);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      const first = filterPalette(input.value)[0];
      if (first) { close(); navigate(first.path); }
    }
  });
  dialog.append(h("div", { class: "palette-head" }, icon("search", 16), input,
    h("kbd", { class: "kbd" }, "esc")), list);
  dialog.addEventListener("click", (event) => { if (event.target === dialog) close(); });
  document.body.append(dialog);
  draw();
  dialog.showModal();
  input.focus();
}

window.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (me) openPalette();
    return;
  }
  const target = event.target as HTMLElement | null;
  const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA"
    || target.tagName === "SELECT" || target.isContentEditable);
  if (me && !typing && !event.metaKey && !event.ctrlKey && !event.altKey
      && event.key.toLowerCase() === "c") {
    navigate("#/connect");
  }
});

function shell(route: Route, content: HTMLElement): HTMLElement {
  const logout = h("button", { class: "side-item side-logout", type: "button" }, icon("logout"), h("span", {}, "Sign out"));
  logout.addEventListener("click", async () => {
    try { await api.logout(); } catch { /* session may already be gone */ }
    me = null;
    toast("Signed out.");
    navigate("#/welcome");
    render();
  });
  const paletteBtn = h("button", { class: "palette-trigger", type: "button",
    "aria-label": "Open command palette" },
    icon("search", 14), h("span", {}, "Jump to…"),
    h("span", { class: "kbd-row" }, h("kbd", { class: "kbd" }, "⌘"), h("kbd", { class: "kbd" }, "K")));
  paletteBtn.addEventListener("click", openPalette);
  const orgInitial = (me?.org.name ?? "S").trim().charAt(0).toUpperCase() || "S";
  const sidebar = h("aside", { class: "sidebar" },
    h("div", { class: "side-brand" },
      h("a", { class: "brand", href: "#/", "aria-label": "Sintry — databases" }, mark(22), h("span", {}, "sintry"))),
    h("div", { class: "workspace", title: me?.org.name ?? "" },
      h("span", { class: "workspace-avatar", "aria-hidden": "true" }, orgInitial),
      h("span", { class: "workspace-name" }, me?.org.name ?? ""),
      h("span", { class: "workspace-plan" }, "Workspace")),
    paletteBtn,
    h("nav", { class: "side-nav", "aria-label": "Primary" },
      h("p", { class: "side-section" }, "Watch"),
      ...NAV.map((item) => h("a", {
        class: "side-item", href: item.path,
        ...(item.routes.includes(route.name) ? { "aria-current": "page" } : {}),
      }, icon(item.icon), h("span", {}, item.label)))),
    h("div", { class: "side-foot" },
      h("a", { class: "btn btn-primary btn-block", href: "#/connect" }, icon("plus", 15), "Connect database"),
      h("a", { class: "side-item", href: "#/welcome" }, icon("globe"), h("span", {}, "Landing page")),
      logout,
      h("p", { class: "side-note" }, "Healthy means restore-tested.")),
  );
  const topbar = h("header", { class: "topbar" },
    h("nav", { class: "crumbs", "aria-label": "Breadcrumb" },
      h("a", { href: "#/" }, me?.org.name ?? "Sintry"),
      h("span", { class: "crumb-sep", "aria-hidden": "true" }, "/"),
      h("span", { "aria-current": "page" }, CRUMBS[route.name])),
    h("span", { class: "topbar-status" },
      h("span", { class: "health-dot health-dot-live", "aria-hidden": "true" }),
      "Watching"),
  );
  const main = h("main", { class: "main", id: "main" }, content);
  // Snappy: warm route data on hover/focus so the click renders instantly.
  const PREFETCH: Record<string, () => void> = {
    "#/": () => prefetch("databases", () => api.databases().then((r) => r.databases)),
    "#/storage": () => prefetch("storage", () => api.storageTargets().then((r) => r.storageTargets)),
    "#/alerts": () => prefetch("alerts", () => api.alerts().then((r) => r.alerts)),
    "#/settings": () => prefetch("settings", async () => {
      const [{ webhooks }, { auditEvents }] = await Promise.all([api.webhooks(), api.auditEvents(100)]);
      return { webhooks, auditEvents };
    }),
  };
  for (const item of NAV) {
    const warm = PREFETCH[item.path];
    if (!warm) continue;
    for (const link of Array.from(sidebar.querySelectorAll(`a[href="${item.path}"]`))) {
      link.addEventListener("pointerenter", warm);
      link.addEventListener("focus", warm);
    }
  }
  const mobileNav = h("nav", { class: "mobile-nav", "aria-label": "Primary" },
    ...NAV.map((item) => h("a", {
      class: "mobile-item", href: item.path,
      ...(item.routes.includes(route.name) ? { "aria-current": "page" } : {}),
    }, icon(item.icon, 19), h("span", {}, item.label))),
    h("a", { class: "mobile-item mobile-connect", href: "#/connect" }, icon("plus", 19), h("span", {}, "Connect")));
  return h("div", { class: "shell" }, sidebar,
    h("div", { class: "shell-main" }, topbar, main), mobileNav);
}

function render(): void {
  const route = parseRoute(window.location.hash);
  document.title = route.name === "login" ? "Sign in · Sintry" : "Sintry — verified Postgres backups";

  if (!meChecked) {
    root!.replaceChildren(h("main", { class: "main" }, spinner("Opening the watch floor…")));
    void (async () => {
      try { me = await api.me(); } catch { me = null; }
      meChecked = true;
      render();
    })();
    return;
  }

  const decision = resolveRoute(route, me !== null);
  if (decision.kind === "redirect") { navigate(decision.to); return; }
  if (decision.route.name === "landing") {
    root!.replaceChildren(landingScreen({ signedIn: me !== null }));
    return;
  }
  if (decision.route.name === "login") {
    root!.replaceChildren(loginScreen({ setMe: (next) => { me = next; meChecked = true; } }));
    return;
  }

  const content =
    route.name === "overview" ? overviewScreen(ctx)
    : route.name === "connect" ? connectScreen(ctx)
    : route.name === "database" ? databaseScreen(ctx, route.id)
    : route.name === "storage" ? storageScreen(ctx)
    : route.name === "alerts" ? alertsScreen(ctx)
    : route.name === "settings" ? settingsScreen(ctx)
    : emptyState("This page is not being watched",
        "The route does not exist. Your databases, however, are still exactly where you left them.",
        h("a", { class: "btn btn-primary", href: "#/" }, "Back to databases"));

  root!.replaceChildren(shell(route, content));
  window.scrollTo({ top: 0 });
}

window.addEventListener("hashchange", render);
render();
