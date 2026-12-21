export type Route =
  | { name: "overview" } | { name: "databases" } | { name: "login" } | { name: "landing" } | { name: "connect" }
  | { name: "database"; id: string; tab?: "settings" } | { name: "storage" } | { name: "integrations" }
  | { name: "alerts" } | { name: "settings"; section: SettingsSection } | { name: "docs"; page: string } | { name: "not-found" };

export type SettingsSection = "preferences" | "team" | "connections" | "audit";

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, "").replace(/\/$/, "") || "/";
  if (path === "/") return { name: "overview" };
  if (path === "/login") return { name: "login" };
  if (path === "/welcome") return { name: "landing" };
  if (path === "/docs") return { name: "docs", page: "home" };
  const docsMatch = /^\/docs\/([a-z0-9-]+)$/.exec(path);
  if (docsMatch?.[1]) return { name: "docs", page: docsMatch[1] };
  if (path === "/databases") return { name: "databases" };
  if (path === "/connect") return { name: "connect" };
  if (path === "/storage") return { name: "storage" };
  if (path === "/integrations") return { name: "integrations" };
  if (path === "/alerts") return { name: "alerts" };
  if (path === "/settings") return { name: "settings", section: "preferences" };
  const settingsMatch = /^\/settings\/(team|connections|audit)$/.exec(path);
  if (settingsMatch?.[1]) {
    return { name: "settings", section: settingsMatch[1] as SettingsSection };
  }
  const match = /^\/databases\/([^/]+)(\/settings)?$/.exec(path);
  if (match?.[1]) return { name: "database", id: decodeURIComponent(match[1]),
    ...(match[2] ? { tab: "settings" as const } : {}) };
  return { name: "not-found" };
}

export type RouteDecision =
  | { kind: "render"; route: Route }
  | { kind: "redirect"; to: string };

/**
 * Where a route lands given the session. The landing page is public and
 * stays reachable while signed in — only the login screen bounces a
 * signed-in visitor to the dashboard. Signed-out visitors get the
 * landing at the root and are sent to login for app routes.
 */
export function resolveRoute(route: Route, signedIn: boolean): RouteDecision {
  if (!signedIn) {
    if (route.name === "docs") return { kind: "render", route };
    if (route.name === "overview" || route.name === "landing") {
      return { kind: "render", route: { name: "landing" } };
    }
    if (route.name === "login") return { kind: "render", route };
    return { kind: "redirect", to: "#/login" };
  }
  if (route.name === "login") return { kind: "redirect", to: "#/" };
  return { kind: "render", route };
}

export function navigate(path: string): void {
  window.location.hash = path;
}
