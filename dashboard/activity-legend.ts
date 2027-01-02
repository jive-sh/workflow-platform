import { Option, Record } from "effect";
import type { ActivityStep } from "../src/activity";
import type { VisibleRange } from "./activity";
import { crossingPaths } from "./activity-crossings";
import { mergeGeometry } from "./activity-graph";
import { icon } from "./activity-icons";
import { activityStyles } from "./activity-styles";

export const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => {
  const result = document.createElement(tag);
  result.className = className;
  if (text) result.textContent = text;
  if (result instanceof HTMLButtonElement) result.type = "button";
  return result;
};

export interface Detail {
  title: string;
  description: string;
}

export function routingOutline({ width, height, points }: ReturnType<typeof mergeGeometry>) {
  const outline = points.map((point) => point.x + "," + point.y).join(" ");
  return `<svg aria-hidden="true" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><polygon points="${outline}"/></svg>`;
}

export const outcomeTip = '<svg aria-hidden="true" width="16" height="8" viewBox="0 0 16 8"><path d="M0 0 8 8 16 0"/></svg>';

export function mergeIcon(inputs: number) {
  const symbol = element("div", "merge-icon");
  symbol.innerHTML = routingOutline(mergeGeometry(inputs));
  return symbol;
}

function crossingIcon() {
  const symbol = element("div", "glyph crossing-icon");
  const paths = crossingPaths([
    {
      points: [
        { x: 1, y: 12 },
        { x: 23, y: 12 },
      ],
    },
    {
      points: [
        { x: 10, y: 1 },
        { x: 10, y: 23 },
      ],
    },
  ]);
  symbol.innerHTML = `<svg aria-hidden="true" width="100%" height="100%" viewBox="0 0 24 24"><path d="${paths.map((path) => path.d).join(" ")}"/></svg>`;
  return symbol;
}

export const kinds: { readonly [Kind in ActivityStep["kind"]]: Detail } = {
  code: { title: "Deterministic work", description: "Code follows fixed rules." },
  agent: { title: "Agentic work", description: "An agent chooses how to complete the task." },
  decision: { title: "Decision model", description: "A model evaluates the input and returns a verdict." },
  human: { title: "Human approval", description: "A person reviews the work and signs off." },
  subworkflow: { title: "Run workflow", description: "Start the named workflow and wait for it to finish." },
};

const operations = {
  event: { title: "Event", description: "A resource sends an event to its subscribers." },
  action: { title: "Action", description: "The step calls a resource’s action." },
  send: { title: "Enqueue", description: "Start a task in another workflow without waiting." },
  enqueue: { title: "Direct enqueue", description: "A caller can add a task directly." },
  timer: { title: "Timer", description: "A schedule starts a task." },
};

export function diagramFrame(host: HTMLElement) {
  const root = host.attachShadow({ mode: "open" });
  const editor = element("section", "editor");
  root.append(element("style", "", activityStyles), editor);
  const preference = matchMedia("(prefers-color-scheme: dark)");
  let theme: Theme = "device";
  const apply = () => editor.classList.toggle("light", theme === "device" ? !preference.matches : theme === "light");
  preference.addEventListener("change", apply);
  return {
    editor,
    theme(chosen: Theme) {
      theme = chosen;
      apply();
    },
    destroy() {
      preference.removeEventListener("change", apply);
      host.remove();
    },
  };
}

/** The colours a diagram is drawn in: the host's choice, or the device's own scheme. */
export type Theme = "device" | "dark" | "light";

/** The key of a diagram. Over a diagram it closes by itself, and stays within the part of the page that shows. */
export function activityLegend(maybeOverlay: Option.Option<{ signal: AbortSignal; maybeVisibleRange: Option.Option<VisibleRange> }>) {
  const toolbar = element("div", "toolbar");
  const title = element("strong");
  const toggle = element("button", "key-toggle", "Key");
  toggle.insertAdjacentHTML(
    "beforeend",
    '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16"><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  );
  const key = element("section");
  key.id = "key";
  key.hidden = true;
  key.setAttribute("aria-label", "Diagram key");
  toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("aria-controls", key.id);
  const maybeSizing = Option.flatMap(maybeOverlay, ({ signal, maybeVisibleRange }) =>
    Option.map(maybeVisibleRange, (visibleRange) => ({ signal, visibleRange })),
  );
  function sizeOverlay() {
    if (Option.isNone(maybeSizing) || key.hidden) return;
    const { signal, visibleRange } = maybeSizing.value;
    // The native page may show only the top of this WebView. Scroll the key within that slice.
    key.style.removeProperty("--key-room");
    const fit = (maybeRange: Option.Option<{ readonly bottom: number }>) => {
      if (Option.isNone(maybeRange) || key.hidden || signal.aborted) return;
      const room = maybeRange.value.bottom - key.getBoundingClientRect().top;
      key.style.setProperty("--key-room", Math.max(0, room) + "px");
    };
    // A host that fails to answer says no more than one with no answer: the key keeps its own height.
    visibleRange(innerHeight).then(fit, () => fit(Option.none()));
  }
  function show(open: boolean) {
    key.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    if (open) sizeOverlay();
  }
  toggle.onclick = () => show(Boolean(key.hidden));
  if (Option.isSome(maybeOverlay)) {
    const { signal } = maybeOverlay.value;
    key.tabIndex = 0;
    window.addEventListener("resize", sizeOverlay, { signal });
    const dismissOutside = (event: Event) => {
      if (key.hidden) return;
      const path = event.composedPath();
      if (!path.includes(key) && !path.includes(toggle)) show(false);
    };
    document.addEventListener("pointerdown", dismissOutside, { capture: true, signal });
    document.addEventListener("focusin", dismissOutside, { signal });
    document.addEventListener(
      "keydown",
      (event) => {
        if (key.hidden || event.key !== "Escape") return;
        // One Escape closes one thing.
        event.preventDefault();
        show(false);
        toggle.focus({ preventScroll: true });
      },
      { signal },
    );
  }
  toolbar.append(title, toggle);
  const item = (symbol: HTMLElement, detail: Detail) => {
    const row = element("div", "key-item");
    const copy = element("div");
    copy.append(element("strong", "", detail.title), element("span", "", detail.description));
    row.append(symbol, copy);
    key.append(row);
  };
  for (const [name, detail] of Record.toEntries(kinds)) item(icon(name), detail);
  const outcome = element("div", "outcome", "Yes");
  outcome.insertAdjacentHTML("beforeend", outcomeTip);
  item(outcome, { title: "Outcome", description: "Follow the line from a task’s bottom label to its matching queue or end." });
  item(mergeIcon(2), { title: "Merge", description: "A task follows any one of the incoming paths and continues along the single line." });
  item(crossingIcon(), { title: "Crossing", description: "A semicircle shows where two paths cross without joining." });
  for (const [name, detail] of Record.toEntries(operations)) item(icon(name), detail);
  key.append(
    element(
      "p",
      "",
      "Start icons show triggers. Each step shows who performs it at the top left and external actions below. Models appear in priority order under their group name. The larger icon with a dot marks the active model for new tasks. Select a model to see its subscription usage.",
    ),
    element("p", "", "In progress shows tasks waiting on paths and running in steps, regardless of when they started. Select a count to inspect the tasks."),
    element(
      "p",
      "",
      "Finished includes only tasks that finished the workflow in the selected period. Counts and percentages show how many reached each queue, step or end. Statistics include work on those tasks before the period began.",
    ),
  );
  return { toolbar, title, toggle, key, close: () => show(false) };
}

export function mountActivityLegend({ element: container, theme }: { element: HTMLElement; theme: Theme }) {
  const host = element("div");
  container.replaceChildren(host);
  const frame = diagramFrame(host);
  frame.theme(theme);
  const legend = activityLegend(Option.none());
  legend.title.textContent = "Activity diagram";
  frame.editor.append(legend.toolbar, legend.key);
  return { destroy: frame.destroy };
}
