export type Route =
  | { name: "overview" } | { name: "databases" } | { name: "login" } | { name: "landing" } | { name: "connect" }
  | { name: "database"; id: string } | { name: "storage" }
  | { name: "alerts" } | { name: "settings" } | { name: "not-found" };

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, "").replace(/\/$/, "") || "/";
  if (path === "/") return { name: "overview" };
  if (path === "/login") return { name: "login" };
  if (path === "/welcome") return { name: "landing" };
  if (path === "/databases") return { name: "databases" };
  if (path === "/connect") return { name: "connect" };
  if (path === "/storage") return { name: "storage" };
  if (path === "/alerts") return { name: "alerts" };
  if (path === "/settings") return { name: "settings" };
  const match = /^\/databases\/([^/]+)$/.exec(path);
  if (match?.[1]) return { name: "database", id: decodeURIComponent(match[1]) };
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
