import { api, type Me } from "./api.ts";
import { emptyState, h, mark, spinner, toast } from "./dom.ts";
import { databaseScreen } from "./detail.ts";
import { connectScreen, loginScreen, overviewScreen, type Ctx } from "./screens.ts";
import { alertsScreen, settingsScreen, storageScreen } from "./settings.ts";
import { navigate, parseRoute, type Route } from "./router.ts";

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

const NAV: Array<{ path: string; label: string; routes: Route["name"][] }> = [
  { path: "#/", label: "Databases", routes: ["overview", "database", "connect"] },
  { path: "#/storage", label: "Storage", routes: ["storage"] },
  { path: "#/alerts", label: "Alerts", routes: ["alerts"] },
  { path: "#/settings", label: "Settings", routes: ["settings"] },
];

function shell(route: Route, content: HTMLElement): HTMLElement {
  const logout = h("button", { class: "btn btn-ghost btn-small", type: "button" }, "Sign out");
  logout.addEventListener("click", async () => {
    try { await api.logout(); } catch { /* session may already be gone */ }
    me = null;
    toast("Signed out.");
    navigate("#/login");
    render();
  });
  const header = h("header", { class: "topbar" },
    h("div", { class: "topbar-in" },
      h("a", { class: "brand", href: "#/", "aria-label": "Sintry — databases" }, mark(28), h("span", {}, "sintry")),
      h("nav", { class: "nav", "aria-label": "Primary" },
        ...NAV.map((item) => h("a", {
          href: item.path,
          ...(item.routes.includes(route.name) ? { "aria-current": "page" } : {}),
        }, item.label))),
      h("div", { class: "topbar-right" },
        h("span", { class: "org-name", title: me?.org.name ?? "" }, me?.org.name ?? ""),
        h("a", { class: "btn btn-primary btn-small", href: "#/connect" }, "Connect"),
        logout,
      ),
    ));
  const main = h("main", { class: "main", id: "main" }, content);
  const footer = h("footer", { class: "footer" },
    h("span", {}, "Sintry — verified Postgres backups, in storage you control."),
    h("span", { class: "mono" }, "healthy = restore-tested"),
  );
  return h("div", {}, header, main, footer);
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

  if (!me) {
    if (route.name !== "login") navigate("#/login");
    root!.replaceChildren(loginScreen({ setMe: (next) => { me = next; meChecked = true; } }));
    return;
  }
  if (route.name === "login") { navigate("#/"); return; }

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
