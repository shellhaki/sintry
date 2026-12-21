/** Theme preference: system | light | dark, persisted, no-flash via
 * the inline script in index.html setting data-theme before CSS. */
export type ThemePref = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export const THEME_KEY = "sintry-theme";

export function parseThemePref(raw: string | null | undefined): ThemePref {
  return raw === "light" || raw === "dark" || raw === "system" ? raw : "system";
}
export function resolveTheme(pref: ThemePref, systemDark: boolean): ResolvedTheme {
  if (pref === "light" || pref === "dark") return pref;
  return systemDark ? "dark" : "light";
}
export function nextThemePref(resolved: ResolvedTheme): ThemePref {
  return resolved === "dark" ? "light" : "dark";
}

const systemDark = () =>
  typeof matchMedia !== "undefined" && matchMedia("(prefers-color-scheme: dark)").matches;

export function themePref(): ThemePref {
  try { return parseThemePref(localStorage.getItem(THEME_KEY)); }
  catch { return "system"; }
}
export function resolvedTheme(): ResolvedTheme {
  const attr = document.documentElement.dataset.theme;
  return attr === "light" || attr === "dark"
    ? attr : resolveTheme(themePref(), systemDark());
}
export function applyTheme(pref: ThemePref): ResolvedTheme {
  const resolved = resolveTheme(pref, systemDark());
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.themePref = pref;
  root.style.colorScheme = resolved;
  document.querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", resolved === "dark" ? "#171717" : "#fdfdfd");
  try { localStorage.setItem(THEME_KEY, pref); } catch { /* private mode */ }
  window.dispatchEvent(new CustomEvent("sintry-theme", { detail: { pref, resolved } }));
  return resolved;
}
export function initTheme(): void {
  applyTheme(themePref());
  if (typeof matchMedia !== "undefined") {
    matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => {
      if (themePref() === "system") applyTheme("system");
    });
  }
}

const SUN = '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>';
const MOON = '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>';
function themeIcon(resolved: ResolvedTheme): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "17"); svg.setAttribute("height", "17");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8"); svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("aria-hidden", "true"); svg.classList.add("icon");
  svg.innerHTML = resolved === "dark" ? SUN : MOON;
  return svg;
}
/** Sun/moon toggle button; icon + label track the resolved theme. */
export function themeToggle(className: string): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = className;
  const paint = () => {
    const resolved = resolvedTheme();
    btn.replaceChildren(themeIcon(resolved));
    btn.setAttribute("aria-label",
      resolved === "dark" ? "Switch to light mode" : "Switch to dark mode");
    btn.title = resolved === "dark" ? "Light mode" : "Dark mode";
  };
  paint();
  btn.addEventListener("click", () => applyTheme(nextThemePref(resolvedTheme())));
  window.addEventListener("sintry-theme", paint);
  return btn;
}
