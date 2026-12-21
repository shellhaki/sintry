import { healthLabel, type HealthState } from "./format.ts";

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | number | boolean | undefined>;

/** Tiny DOM builder. Strings always become text nodes — API data is never HTML. */
export function h(tag: string, attrs: Attrs = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (key === "class") el.className = String(value);
    else if (key.startsWith("data-") || key.startsWith("aria-") || key === "role" || key === "title") {
      el.setAttribute(key, String(value));
    } else if (key in el) {
      (el as unknown as Record<string, unknown>)[key] = value;
    } else el.setAttribute(key, String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child);
  }
  return el;
}

const RING_PATHS = [
  "M 193.26 44.47 A 106.0 106.0 0 1 1 71.83 38.11",
  "M 204.08 152.72 A 80.0 80.0 0 1 1 198.64 90.44",
  "M 187.45 74.47 A 80.0 80.0 0 0 1 205.62 108.65",
  "M 76.03 129.81 A 52.0 52.0 0 0 1 168.98 95.99",
  "M 177.45 111.93 A 52.0 52.0 0 0 1 95.99 168.98",
];

/**
 * The Sintry mark: broken concentric retention rings around the verified point.
 * As a health glyph the rings take the state color; the center point is lime
 * only when the latest copy is verified — lime is a signal, never decoration.
 */
export function mark(size = 28, health?: HealthState, spinning = false): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 256 256");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", `mark${spinning ? " mark-spin" : ""}${health ? ` mark-${health}` : ""}`);
  const ringColor =
    health === "failing" ? "var(--red)"
    : health === "degraded" ? "var(--amber)"
    : health === "pending" || health === "paused" ? "var(--faint)"
    : "var(--lime)";
  for (const [index, d] of RING_PATHS.entries()) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", ringColor);
    path.setAttribute("stroke-width", "15");
    path.setAttribute("class", index % 2 === 0 ? "ring-a" : "ring-b");
    svg.append(path);
  }
  const center = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  center.setAttribute("cx", "128");
  center.setAttribute("cy", "128");
  center.setAttribute("r", "23");
  center.setAttribute("fill", !health || health === "healthy" ? "var(--lime)" : ringColor);
  if (health === "healthy") center.setAttribute("class", "mark-pulse");
  svg.append(center);
  return svg;
}

export function healthBadge(health: HealthState): HTMLElement {
  return h("span", { class: `health health-${health}` },
    h("span", { class: "health-dot", "aria-hidden": "true" }),
    h("span", {}, healthLabel(health)));
}

const ICON_PATHS: Record<string, string[]> = {
  database: ["M12 3c4.97 0 9 1.34 9 3s-4.03 3-9 3-9-1.34-9-3 4.03-3 9-3Z", "M3 6v12c0 1.66 4.03 3 9 3s9-1.34 9-3V6", "M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3"],
  storage: ["M22 12H2", "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z", "M6 16h.01"],
  bell: ["M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9", "M10.3 21a1.94 1.94 0 0 0 3.4 0"],
  settings: ["M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z", "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"],
  plus: ["M12 5v14", "M5 12h14"],
  search: ["M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z", "m21 21-4.3-4.3"],
  logout: ["M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4", "m16 17 5-5-5-5", "M21 12H9"],
  check: ["M20 6 9 17l-5-5"],
  x: ["M18 6 6 18", "m6 6 12 12"],
  chevron: ["m9 18 6-6-6-6"],
  home: ["m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z", "M9 22V12h6v10"],
  chevrons: ["m7 15 5 5 5-5", "m7 9 5-5 5 5"],
  refresh: ["M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8", "M21 3v5h-5", "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16", "M8 16H3v5"],
  shield: ["M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z", "m9 12 2 2 4-4"],
  clock: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z", "M12 6v6l4 2"],
  download: ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "m7 10 5 5 5-5", "M12 15V3"],
  play: ["M6 4l14 8-14 8z"],
  trash: ["M3 6h18", "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6", "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"],
  filter: ["M22 3H2l8 9.46V19l4 2v-8.54Z"],
  external: ["M15 3h6v6", "M10 14 21 3", "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"],
  users: ["M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2", "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z", "M22 21v-2a4 4 0 0 0-3-3.87", "M16 3.13a4 4 0 0 1 0 7.75"],
  grid: ["M3 3h7v7H3z", "M14 3h7v7h-7z", "M14 14h7v7h-7z", "M3 14h7v7H3z"],
  list: ["M8 6h13", "M8 12h13", "M8 18h13", "M3 6h.01", "M3 12h.01", "M3 18h.01"],
  dots: ["M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z", "M12 6a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z", "M12 20a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z"],
  pause: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z", "M10 15V9", "M14 15V9"],
  book: ["M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"],
  key: ["m21 2-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4"],
  zap: ["M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"],
  layers: ["m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z", "m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65", "m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"],
  arrow: ["M5 12h14", "m12 5 7 7-7 7"],
  code: ["m16 18 6-6-6-6", "m8 6-6 6 6 6"],
  gauge: ["m12 14 4-4", "M3.34 19a10 10 0 1 1 17.32 0"],
  globe: ["M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z", "M2 12h20", "M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z"],
};

/** 16px stroke icon (Lucide-style paths, ISC). Decorative; label lives beside it. */
export function icon(name: keyof typeof ICON_PATHS, size = 16): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "icon");
  for (const d of ICON_PATHS[name] ?? []) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

export function spinner(label: string): HTMLElement {
  return h("div", { class: "state", role: "status", "aria-busy": "true" },
    mark(44, "pending", true), h("p", { class: "state-title" }, label));
}

export function emptyState(title: string, body: string, action?: HTMLElement): HTMLElement {
  return h("div", { class: "state" },
    mark(52, "pending"), h("p", { class: "state-title" }, title),
    h("p", { class: "state-body" }, body), action);
}

export function errorState(message: string, retry: () => void): HTMLElement {
  const button = h("button", { class: "btn btn-ghost", type: "button" }, "Try again");
  button.addEventListener("click", retry);
  return h("div", { class: "state", role: "alert" },
    mark(52, "failing"), h("p", { class: "state-title" }, "That did not load"),
    h("p", { class: "state-body" }, message), button);
}

let liveRegion: HTMLElement | null = null;
export function announce(message: string): void {
  if (!liveRegion) {
    liveRegion = h("div", { class: "sr-only", "aria-live": "polite" });
    document.body.append(liveRegion);
  }
  liveRegion.textContent = "";
  window.setTimeout(() => { if (liveRegion) liveRegion.textContent = message; }, 30);
}

export function toast(message: string, kind: "ok" | "error" = "ok"): void {
  const el = h("div", { class: `toast toast-${kind}`, role: kind === "error" ? "alert" : "status" },
    h("span", { class: "toast-icon", "aria-hidden": "true" }, icon(kind === "error" ? "x" : "check", 14)),
    h("span", { class: "toast-msg" }, message));
  document.body.append(el);
  announce(message);
  window.setTimeout(() => el.classList.add("toast-in"));
  window.setTimeout(() => { el.classList.remove("toast-in"); window.setTimeout(() => el.remove(), 250); }, 5200);
}

export interface SheetOptions {
  title: string;
  subtitle?: string;
  body: HTMLElement;
  variant?: "drawer" | "modal";
  invoker?: HTMLElement;
  onClose?: () => void;
}

/**
 * Sheet system (v12): forms never take you to another page. Longer forms
 * slide in as a right drawer, short forms pop as a centered modal —
 * backdrop blur/fade, spring easing, focus trap, Esc/backdrop close,
 * focus returns to the invoker, reduced-motion safe.
 */
export function openSheet(options: SheetOptions): () => void {
  const variant = options.variant ?? "modal";
  const reduced = typeof matchMedia !== "undefined"
    && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const closeButton = h("button", { class: "icon-btn sheet-close", type: "button",
    "aria-label": `Close ${options.title}` }, icon("x", 16));
  const sheet = h("div", { class: `sheet sheet-${variant}`, role: "dialog",
    "aria-modal": "true", "aria-label": options.title },
    h("div", { class: "sheet-head" },
      h("div", { class: "sheet-head-copy" },
        h("h2", {}, options.title),
        options.subtitle ? h("p", {}, options.subtitle) : null),
      closeButton),
    h("div", { class: "sheet-body" }, options.body));
  const overlay = h("div", { class: "sheet-overlay" }, sheet);
  const app = document.getElementById("app");
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey, true);
    app?.removeAttribute("inert");
    document.body.classList.remove("sheet-lock");
    const finish = () => { overlay.remove(); options.invoker?.focus(); options.onClose?.(); };
    if (reduced) { finish(); return; }
    overlay.classList.add("sheet-closing");
    window.setTimeout(finish, 240);
  };
  const focusables = () => Array.from(sheet.querySelectorAll<HTMLElement>(
    "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]),"
    + " textarea:not([disabled]), [tabindex]:not([tabindex='-1'])"))
    .filter((el) => el.offsetParent !== null || el === document.activeElement);
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); close(); return; }
    if (event.key !== "Tab") return;
    const items = focusables();
    if (items.length === 0) { event.preventDefault(); return; }
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault(); last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault(); first.focus();
    }
  };
  closeButton.addEventListener("click", close);
  overlay.addEventListener("mousedown", (event) => {
    if (event.target === overlay) close();
  });
  document.addEventListener("keydown", onKey, true);
  document.body.append(overlay);
  document.body.classList.add("sheet-lock");
  app?.setAttribute("inert", "");
  requestAnimationFrame(() => {
    overlay.classList.add("sheet-open");
    const first = sheet.querySelector<HTMLElement>(
      "input:not([disabled]), select:not([disabled]), textarea:not([disabled]),"
      + " button:not([disabled]):not(.sheet-close)");
    (first ?? closeButton).focus();
  });
  return close;
}

/** Short-form modal (kept name for existing callers). */
export function openDialog(title: string, body: HTMLElement, invoker?: HTMLElement): () => void {
  return openSheet({ title, body, variant: "modal", ...(invoker ? { invoker } : {}) });
}

export function field(
  label: string, control: HTMLElement, help?: string, errorId?: string,
): HTMLElement {
  const id = control.id;
  const labelEl = h("label", { class: "field-label", ...(id ? { for: id } : {}) }, label);
  const parts: Child[] = [labelEl, control];
  if (help) parts.push(h("p", { class: "field-help", ...(id ? { id: `${id}-help` } : {}) }, help));
  if (errorId) parts.push(h("p", { class: "field-error", id: errorId, role: "alert" }));
  return h("div", { class: "field" }, ...parts);
}

export function textInput(attrs: Attrs): HTMLInputElement {
  return h("input", { class: "input", ...attrs }) as HTMLInputElement;
}

export interface SelectOption { value: string; label: string }
export type CustomSelect = HTMLElement & {
  value: string;
  setOptions: (options: SelectOption[], value?: string) => void;
};

let selectSeq = 0;

/** Advanced custom dropdown replacing native <select> everywhere:
 *  dark listbox, check mark, hover/keyboard (arrows, Home/End, Enter,
 *  Esc, typeahead), focus ring, animated open, full ARIA combobox. */
export function customSelect(opts: {
  id?: string;
  class?: string;
  ariaLabel?: string;
  options: SelectOption[];
  value?: string;
  placeholder?: string;
}): CustomSelect {
  const uid = `cs-${++selectSeq}`;
  let options = opts.options;
  let value = opts.value ?? options[0]?.value ?? "";
  let open = false;
  let active = Math.max(0, options.findIndex((o) => o.value === value));
  let typeBuf = "";
  let typeAt = 0;

  const label = h("span", { class: "cs-label" });
  const trigger = h("button", {
    type: "button", class: "input cs-trigger",
    ...(opts.id ? { id: opts.id } : {}),
    role: "combobox", "aria-haspopup": "listbox", "aria-expanded": "false",
    "aria-controls": `${uid}-list`,
    ...(opts.ariaLabel ? { "aria-label": opts.ariaLabel } : {}),
  }, label, h("span", { class: "cs-chevron", "aria-hidden": "true" }, icon("chevrons", 14))) as HTMLButtonElement;
  const list = h("ul", { class: "cs-list", id: `${uid}-list`, role: "listbox",
    ...(opts.ariaLabel ? { "aria-label": opts.ariaLabel } : {}) });
  const wrap = h("div", { class: `cs${opts.class ? ` ${opts.class}` : ""}` }, trigger, list) as CustomSelect;

  const paintLabel = () => {
    label.textContent = options.find((o) => o.value === value)?.label ?? opts.placeholder ?? "";
    label.classList.toggle("cs-placeholder", !options.some((o) => o.value === value));
  };
  const paintList = () => {
    list.replaceChildren(...options.map((o, i) => {
      const selected = o.value === value;
      const item = h("li", {
        class: `cs-option${selected ? " cs-selected" : ""}${i === active ? " cs-active" : ""}`,
        id: `${uid}-opt-${i}`, role: "option", "aria-selected": String(selected),
      }, h("span", { class: "cs-option-label" }, o.label),
        selected ? h("span", { class: "cs-check", "aria-hidden": "true" }, icon("check", 14)) : null);
      item.addEventListener("mousedown", (e) => { e.preventDefault(); choose(i); });
      item.addEventListener("mousemove", () => { if (active !== i) { active = i; paintList(); } });
      return item;
    }));
    trigger.setAttribute("aria-activedescendant", open && options[active] ? `${uid}-opt-${active}` : "");
    list.children[active]?.scrollIntoView({ block: "nearest" });
  };
  const setOpen = (next: boolean) => {
    open = next;
    wrap.classList.toggle("cs-open", open);
    trigger.setAttribute("aria-expanded", String(open));
    if (open) {
      active = Math.max(0, options.findIndex((o) => o.value === value));
      paintList();
      document.addEventListener("mousedown", onOutside, true);
    } else {
      trigger.removeAttribute("aria-activedescendant");
      document.removeEventListener("mousedown", onOutside, true);
    }
  };
  const onOutside = (e: MouseEvent) => { if (!wrap.contains(e.target as Node)) setOpen(false); };
  const choose = (i: number) => {
    const next = options[i];
    if (!next) return;
    const changed = next.value !== value;
    value = next.value;
    paintLabel();
    setOpen(false);
    trigger.focus();
    if (changed) wrap.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const move = (delta: number) => {
    if (!options.length) return;
    active = (active + delta + options.length) % options.length;
    paintList();
  };

  trigger.addEventListener("click", () => setOpen(!open));
  trigger.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) setOpen(true); else move(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Home" || e.key === "End") {
      if (open) { e.preventDefault(); active = e.key === "Home" ? 0 : options.length - 1; paintList(); }
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (open) choose(active); else setOpen(true);
    } else if (e.key === "Escape") {
      if (open) { e.preventDefault(); e.stopPropagation(); setOpen(false); }
    } else if (e.key === "Tab") {
      setOpen(false);
    } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const now = Date.now();
      typeBuf = now - typeAt > 600 ? e.key.toLowerCase() : typeBuf + e.key.toLowerCase();
      typeAt = now;
      const found = options.findIndex((o) => o.label.toLowerCase().startsWith(typeBuf));
      if (found >= 0) { if (!open) setOpen(true); active = found; paintList(); }
    }
  });

  Object.defineProperty(wrap, "value", {
    get: () => value,
    set: (v: string) => { value = v; paintLabel(); if (open) paintList(); },
  });
  wrap.setOptions = (next, nextValue) => {
    options = next;
    value = nextValue ?? (options.some((o) => o.value === value) ? value : options[0]?.value ?? "");
    paintLabel();
    if (open) paintList();
  };
  paintLabel();
  return wrap;
}

export function busyButton(button: HTMLButtonElement, busy: boolean, busyLabel?: string): void {
  if (busy) {
    button.dataset.label = button.textContent ?? "";
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    if (busyLabel) button.textContent = busyLabel;
  } else {
    button.disabled = false;
    button.removeAttribute("aria-busy");
    if (button.dataset.label) button.textContent = button.dataset.label;
  }
}
