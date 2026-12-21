export type Route =
  | { name: "overview" } | { name: "login" } | { name: "landing" } | { name: "connect" }
  | { name: "database"; id: string } | { name: "storage" }
  | { name: "alerts" } | { name: "settings" } | { name: "not-found" };

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, "").replace(/\/$/, "") || "/";
  if (path === "/") return { name: "overview" };
  if (path === "/login") return { name: "login" };
  if (path === "/welcome") return { name: "landing" };
  if (path === "/connect") return { name: "connect" };
  if (path === "/storage") return { name: "storage" };
  if (path === "/alerts") return { name: "alerts" };
  if (path === "/settings") return { name: "settings" };
  const match = /^\/databases\/([^/]+)$/.exec(path);
  if (match?.[1]) return { name: "database", id: decodeURIComponent(match[1]) };
  return { name: "not-found" };
}

export function navigate(path: string): void {
  window.location.hash = path;
}
