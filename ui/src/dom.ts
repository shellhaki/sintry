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
    mark(18, health), h("span", {}, healthLabel(health)));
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
  const el = h("div", { class: `toast toast-${kind}`, role: kind === "error" ? "alert" : "status" }, message);
  document.body.append(el);
  announce(message);
  window.setTimeout(() => el.classList.add("toast-in"));
  window.setTimeout(() => { el.classList.remove("toast-in"); window.setTimeout(() => el.remove(), 250); }, 5200);
}

/** Native dialog with labelled title; returns close(). Focus returns to invoker. */
export function openDialog(title: string, body: HTMLElement, invoker?: HTMLElement): () => void {
  const dialog = h("dialog", { class: "dialog", "aria-label": title }) as HTMLDialogElement;
  const closeButton = h("button", { class: "btn btn-ghost btn-small", type: "button", "aria-label": "Close dialog" }, "Close");
  const close = () => { dialog.close(); dialog.remove(); invoker?.focus(); };
  closeButton.addEventListener("click", close);
  dialog.append(
    h("div", { class: "dialog-head" }, h("h2", {}, title), closeButton),
    body,
  );
  dialog.addEventListener("click", (event) => { if (event.target === dialog) close(); });
  document.body.append(dialog);
  dialog.showModal();
  const first = dialog.querySelector<HTMLElement>("input, select, textarea, button:not([aria-label='Close dialog'])");
  first?.focus();
  return close;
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
