import { api, type Me } from "./api.ts";
import { emptyState, h, icon, mark, spinner, toast } from "./dom.ts";
import { filterPalette } from "./palette.ts";
import { databaseScreen } from "./detail.ts";
import { connectButton, connectScreen, databasesScreen, loginScreen, openConnectDrawer, overviewScreen, type Ctx } from "./screens.ts";
import { alertsScreen, settingsScreen, storageScreen } from "./settings.ts";
import { landingScreen } from "./landing.ts";
import { navigate, parseRoute, resolveRoute, type Route } from "./router.ts";
import { swr } from "./cache.ts";
import { applyTheme, initTheme, themePref, themeToggle, type ThemePref } from "./theme.ts";

initTheme();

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

const NAV: Array<{ path: string; label: string; icon: "home" | "database" | "storage" | "bell" | "settings"; routes: Route["name"][] }> = [
  { path: "#/", label: "Overview", icon: "home", routes: ["overview"] },
  { path: "#/databases", label: "Databases", icon: "database", routes: ["databases", "database", "connect"] },
  { path: "#/storage", label: "Storage", icon: "storage", routes: ["storage"] },
  { path: "#/alerts", label: "Alerts", icon: "bell", routes: ["alerts"] },
  { path: "#/settings", label: "Settings", icon: "settings", routes: ["settings"] },
];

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
          row.addEventListener("click", () => { close(); if (item.path === "#/connect") openConnectDrawer(ctx); else navigate(item.path); });
          return row;
        })));
  };
  input.addEventListener("input", draw);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      const first = filterPalette(input.value)[0];
      if (first) { close(); if (first.path === "#/connect") openConnectDrawer(ctx); else navigate(first.path); }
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
    openConnectDrawer(ctx);
  }
});


function avatarMenu(initial: string, doLogout: () => Promise<void>): HTMLElement {
  const wrap = h("div", { class: "avatar-wrap" });
  const btn = h("button", { class: "user-avatar", type: "button",
    "aria-label": `Account menu: ${me?.user.email ?? ""}`, "aria-haspopup": "menu",
    "aria-expanded": "false" }, initial) as HTMLButtonElement;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const name = (me?.user.email ?? "").split("@")[0] || "Account";
  const item = (label: string, ic: "users" | "shield" | "book", href: string) =>
    h("a", { class: "menu-item", href, role: "menuitem" }, icon(ic, 16), h("span", {}, label));
  const themeRow = (label: string, pref: ThemePref) => {
    const selected = themePref() === pref;
    const row = h("button", { class: "menu-theme", type: "button", role: "menuitemradio",
      "aria-checked": selected ? "true" : "false" },
      h("span", { class: `radio-dot${selected ? " radio-on" : ""}`, "aria-hidden": "true" }),
      h("span", {}, label));
    row.addEventListener("click", () => { applyTheme(pref); close(); });
    return row;
  };
  const signOut = h("button", { class: "menu-item menu-signout", type: "button", role: "menuitem" },
    h("span", {}, "Sign out"));
  signOut.addEventListener("click", () => { close(); void doLogout(); });
  const menu = h("div", { class: "avatar-menu", role: "menu", "aria-label": "Account" },
    h("div", { class: "menu-head" },
      h("p", { class: "menu-name" }, name),
      h("p", { class: "menu-email" }, me?.user.email ?? "")),
    h("div", { class: "menu-group" },
      item("Account", "users", "#/settings"),
      item("Feature previews", "shield", "#/welcome"),
      item("Changelog", "book", "#/welcome")),
    h("div", { class: "menu-group" },
      h("p", { class: "menu-label" }, "Theme"),
      themeRow("System", "system"), themeRow("Dark", "dark"), themeRow("Light", "light")),
    h("div", { class: "menu-group" },
      h("div", { class: "menu-tz" },
        h("div", {}, h("p", { class: "menu-tz-title" }, "Timezone"),
          h("p", { class: "menu-tz-value" }, `Auto (${tz})`)),
        icon("chevron", 16)),
      h("a", { class: "btn btn-primary menu-upgrade", href: "#/settings" }, "Upgrade to Pro")),
    h("div", { class: "menu-group menu-group-last" }, signOut),
  );
  menu.style.display = "none";
  const close = () => { menu.style.display = "none"; btn.setAttribute("aria-expanded", "false");
    document.removeEventListener("click", outside); };
  const outside = (e: MouseEvent) => { if (!wrap.contains(e.target as Node)) close(); };
  btn.addEventListener("click", () => {
    const open = menu.style.display === "none";
    menu.style.display = open ? "" : "none";
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) document.addEventListener("click", outside);
  });
  menu.addEventListener("keydown", (e) => { if (e.key === "Escape") { close(); btn.focus(); } });
  wrap.append(btn, menu);
  return wrap;
}

function shell(route: Route, content: HTMLElement): HTMLElement {
  const doLogout = async () => {
    try { await api.logout(); } catch { /* session may already be gone */ }
    me = null;
    toast("Signed out.");
    navigate("#/welcome");
    render();
  };
  const logout = h("button", { class: "rail-item", type: "button", "aria-label": "Sign out" },
    icon("logout", 20), h("span", { class: "rail-tip" }, "Sign out"));
  logout.addEventListener("click", () => void doLogout());
  const orgInitial = (me?.org.name ?? "S").trim().charAt(0).toUpperCase() || "S";
  const userInitial = (me?.user.email ?? "S").trim().charAt(0).toUpperCase() || "S";
  const plan = (me?.org.plan ?? "free").toUpperCase();

  // Icon rail (Studio NavigationBar): product areas, tooltips, account at foot.
  const rail = h("nav", { class: "rail", "aria-label": "Primary" },
    ...NAV.map((item) => h("a", {
      class: "rail-item", href: item.path, "aria-label": item.label,
      ...(item.routes.includes(route.name) ? { "aria-current": "page" } : {}),
    }, icon(item.icon, 20), h("span", { class: "rail-tip" }, item.label))),
    (() => { const b = h("button", { class: "rail-item", type: "button",
        "aria-label": "Connect database" },
        icon("plus", 20), h("span", { class: "rail-tip" }, "Connect database"));
      b.addEventListener("click", () => openConnectDrawer(ctx, b)); return b; })(),
    h("div", { class: "rail-foot" },
      h("a", { class: "rail-item", href: "#/welcome", "aria-label": "Landing page" },
        icon("globe", 20), h("span", { class: "rail-tip" }, "Landing page")),
      logout),
  );

  // Top bar (Studio header): logo / workspace switcher + plan badge left;
  // Feedback, Search ⌘K, help, avatar right.
  const searchBtn = h("button", { class: "top-search", type: "button", "aria-label": "Search (Command K)" },
    icon("search", 14), h("span", {}, "Search..."),
    h("span", { class: "kbd-row" }, h("kbd", { class: "kbd" }, "⌘K")));
  searchBtn.addEventListener("click", openPalette);
  const topbar = h("header", { class: "topbar" },
    h("a", { class: "top-logo", href: "#/", "aria-label": "Sintry — overview" }, mark(24)),
    h("span", { class: "crumb-sep", "aria-hidden": "true" }, "/"),
    h("a", { class: "org-switch", href: "#/settings", title: "Workspace settings" },
      h("span", { class: "org-avatar", "aria-hidden": "true" }, orgInitial),
      h("span", { class: "org-name" }, me?.org.name ?? "Sintry"),
      h("span", { class: "plan-badge" }, plan),
      icon("chevrons", 14)),
    h("div", { class: "top-actions" },
      h("a", { class: "top-link", href: "#/welcome" }, "Feedback"),
      searchBtn,
      themeToggle("icon-btn theme-toggle-btn"),
      h("a", { class: "icon-btn", href: "#/alerts", "aria-label": "Help and alerts" },
        h("span", { class: "help-mark", "aria-hidden": "true" }, "?")),
      avatarMenu(userInitial, doLogout),
    ),
  );

  const side = secondarySidebar(route);

  const main = h("main", { class: "main", id: "main" }, content);
  const mobileNav = h("nav", { class: "mobile-nav", "aria-label": "Primary" },
    ...NAV.map((item) => h("a", {
      class: "mobile-item", href: item.path,
      ...(item.routes.includes(route.name) ? { "aria-current": "page" } : {}),
    }, icon(item.icon, 19), h("span", {}, item.label))));
  return h("div", { class: "shell" }, topbar,
    h("div", { class: "shell-body" }, rail,
      side,
      h("div", { class: "shell-main" }, main)),
    mobileNav, noticeCard());
}

function noticeCard(): HTMLElement {
  const card = h("aside", { class: "notice-card", "aria-label": "Notice" },
    h("div", { class: "notice-card-head" },
      h("span", { class: "notice-badge" }, "NOTICE"),
      (() => { const x = h("button", { class: "icon-btn", type: "button", "aria-label": "Dismiss notice" }, icon("x", 14));
        x.addEventListener("click", () => { sessionStorage.setItem("sintry-notice", "1"); card.remove(); });
        return x; })()),
    h("p", { class: "notice-card-title" }, "Healthy means restore-tested"),
    h("p", { class: "notice-card-body" },
      "A database only counts as verified when its latest backup restored cleanly in a scratch database."),
    h("a", { class: "btn btn-ghost btn-small", href: "#/welcome" }, "Learn more"));
  if (sessionStorage.getItem("sintry-notice")) card.style.display = "none";
  return card;
}

const NAV_GROUPS_KEY = "sintry-nav-groups";

function navGroupState(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(NAV_GROUPS_KEY);
    if (raw) return JSON.parse(raw) as Record<string, boolean>;
  } catch { /* private mode */ }
  return {};
}

/** Collapsible nav groups (v12): Watch / Respond / Workspace + your
 *  databases. Open state persists; aria-expanded tracks every toggle. */
function secondarySidebar(route: Route): HTMLElement {
  const state = navGroupState();
  const item = (path: string, label: string, ic: "home" | "database" | "storage" | "bell" | "settings" | "users" | "book", active: boolean) =>
    h("a", { class: "side-item", href: path, ...(active ? { "aria-current": "page" } : {}) },
      icon(ic, 16), h("span", {}, label));
  const group = (key: string, label: string, children: HTMLElement[]) => {
    const open = state[key] !== false;
    const body = h("div", { class: "side-group-body", id: `side-group-${key}` }, ...children);
    body.hidden = !open;
    const toggle = h("button", { class: "side-group-toggle", type: "button",
      "aria-expanded": String(open), "aria-controls": `side-group-${key}` },
      h("span", {}, label), icon("chevron", 14)) as HTMLButtonElement;
    toggle.classList.toggle("side-group-open", open);
    toggle.addEventListener("click", () => {
      const next = body.hidden;
      body.hidden = !next;
      toggle.setAttribute("aria-expanded", String(next));
      toggle.classList.toggle("side-group-open", next);
      state[key] = next;
      try { localStorage.setItem(NAV_GROUPS_KEY, JSON.stringify(state)); } catch { /* ignore */ }
    });
    return h("div", { class: "side-group" }, toggle, body);
  };

  // Your databases: searchable, health-dotted, collapsible like the rest.
  const list = h("div", { class: "side-list" }, h("p", { class: "side-empty" }, "Loading…"));
  const search = h("input", { class: "input side-search", type: "search",
    placeholder: "Search databases", "aria-label": "Search databases" }) as HTMLInputElement;
  let databases: Array<{ id: string; name: string; provider: string; health: string }> = [];
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const rows = databases.filter((d) => !q || d.name.toLowerCase().includes(q));
    list.replaceChildren(...(rows.length === 0
      ? [h("p", { class: "side-empty" }, q ? "No databases match." : "No databases yet.")]
      : rows.map((db) => h("a", {
          class: "side-db", href: `#/databases/${db.id}`,
          ...(route.name === "database" && route.id === db.id ? { "aria-current": "page" } : {}),
        },
        h("span", { class: `health-dot health-dot-${db.health}`, "aria-hidden": "true" }),
        h("span", { class: "side-db-name" }, db.name),
        h("span", { class: "side-db-meta" }, db.provider)))));
  };
  search.addEventListener("input", draw);
  void swr("databases", () => api.databases().then((r) => r.databases), (dbs) => {
    databases = dbs; draw();
  }).catch(() => { list.replaceChildren(h("p", { class: "side-empty" }, "Could not load.")); });

  return h("aside", { class: "sidebar", "aria-label": "Workspace navigation" },
    connectButton(ctx, "btn btn-primary side-connect"),
    group("watch", "Watch", [
      item("#/", "Overview", "home", route.name === "overview"),
      item("#/databases", "Databases", "database",
        route.name === "databases" || route.name === "database" || route.name === "connect"),
      item("#/storage", "Storage", "storage", route.name === "storage"),
    ]),
    group("respond", "Respond", [
      item("#/alerts", "Alerts", "bell", route.name === "alerts"),
    ]),
    group("workspace", "Workspace", [
      item("#/settings", "Settings", "settings", route.name === "settings"),
      item("#/settings", "Members", "users", false),
      item("#/settings", "Audit log", "book", false),
      item("#/welcome", "Landing page", "home", false),
    ]),
    group("databases", "Your databases", [search, list]),
  );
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
    root!.replaceChildren(landingScreen({ signedIn: me !== null, onConnect: () => openConnectDrawer(ctx) }));
    return;
  }
  if (decision.route.name === "login") {
    root!.replaceChildren(loginScreen({ setMe: (next) => { me = next; meChecked = true; } }));
    return;
  }

  const content =
    route.name === "overview" ? overviewScreen(ctx)
    : route.name === "databases" ? databasesScreen(ctx)
    : route.name === "connect" ? connectScreen(ctx)
    : route.name === "database" ? databaseScreen(ctx, route.id)
    : route.name === "storage" ? storageScreen(ctx)
    : route.name === "alerts" ? alertsScreen(ctx)
    : route.name === "settings" ? settingsScreen(ctx)
    : emptyState("This page is not being watched",
        "The route does not exist. Your databases, however, are still exactly where you left them.",
        h("a", { class: "btn btn-primary", href: "#/" }, "Back to overview"));

  root!.replaceChildren(shell(route, content));
  window.scrollTo({ top: 0 });
}

window.addEventListener("hashchange", render);
render();
