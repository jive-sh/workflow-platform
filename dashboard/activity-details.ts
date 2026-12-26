import { Array as Arr, Option } from "effect";
import type { ActivityMeasurements } from "../src/activity";
import { element, type Detail } from "./activity-legend";
import type { ModelReadout } from "./activity-models";
import { durationText, findTaskCount, taskCountText, taskStatusLabel, type TaskStatus } from "./activity-readings";
import { icon, type SymbolName } from "./activity-icons";
import { usageTableHtml } from "./activity-usage-table";
import { adoptNothing, reconcileChildren } from "./activity-reconcile";
import { placeTooltip, positionTooltip, type TooltipPlacement, type TooltipSide } from "./activity-tooltip";
import type { activityViewport } from "./activity-viewport";
import { isOn, isSame } from "./dom";

interface TaskList {
  label: string;
  maybeData: Option.Option<ActivityMeasurements>;
  status: TaskStatus;
  asOf: number;
}

export const badgeLabel = ({ title, description }: Detail) => title + ". " + description.replaceAll("\n", ". ");

/** What a list of a group's choices is called. */
const groupOf = (choices: readonly ModelReadout[]) => Option.getOrThrow(Arr.head(choices)).group;

function modelTable(choices: readonly ModelReadout[]) {
  const table = element("table");
  table.setAttribute("aria-label", groupOf(choices));
  table.innerHTML = usageTableHtml({ choices: choices.map(({ model }) => model), now: Date.now() });
  return table;
}

interface Tooltip {
  readonly title: string;
  readonly content: () => HTMLElement;
  readonly side: TooltipSide;
}

export function activityDetails({
  editor,
  signal,
  viewport,
}: {
  editor: HTMLElement;
  signal: AbortSignal;
  viewport: Pick<ReturnType<typeof activityViewport>, "stage" | "region" | "canvasRegion" | "reveal">;
}) {
  const { stage } = viewport;
  const hint = element("div");
  hint.id = "hint";
  hint.setAttribute("role", "tooltip");
  // Keep keyboard focus on the button when the reader pans from its tooltip.
  hint.onmousedown = (event) => event.preventDefault();
  hint.hidden = true;
  const dialog = element("dialog");
  dialog.id = "tasks";
  dialog.setAttribute("aria-labelledby", "task-title");
  // The stage carries the pan and zoom. Its tooltip moves and scales with the element it describes.
  stage.append(hint);
  editor.append(dialog);
  const tooltips = new WeakMap<Element, Tooltip>();
  const taskLists = new WeakMap<Element, TaskList>();
  /** The element whose tooltip is open, and where the tooltip went when it opened. */
  let maybeActive = Option.none<HTMLElement>();
  let maybePlacement = Option.none<TooltipPlacement>();
  let pinned = false;
  /** The element whose tasks are listed. */
  let maybeListed = Option.none<HTMLElement>();
  const isActive = (element: Element) => isSame(maybeActive, element);
  const tooltipOf = (element: Element) => Option.getOrThrow(Option.fromUndefinedOr(tooltips.get(element)));
  const tasksOf = (element: Element) => Option.getOrThrow(Option.fromUndefinedOr(taskLists.get(element)));

  /** Close the tooltip. The result says whether one was open. */
  function dismiss() {
    if (Option.isNone(maybeActive)) return false;
    maybeActive.value.removeAttribute("aria-describedby");
    maybeActive = Option.none();
    maybePlacement = Option.none();
    pinned = false;
    hint.hidden = true;
    hint.style.removeProperty("max-width");
    hint.classList.remove("pinned");
    hint.replaceChildren();
    return true;
  }

  function place() {
    if (Option.isNone(maybeActive)) return;
    const active = maybeActive.value;
    const target = viewport.region(active.getBoundingClientRect());
    // offsetWidth rounds to whole pixels, which would shift the triangle off its element.
    const { width, height } = viewport.region(hint.getBoundingClientRect());
    const size = { width, height };
    const placement = Option.getOrElse(maybePlacement, () => placeTooltip({ target, size, view: viewport.canvasRegion(), side: tooltipOf(active).side }));
    maybePlacement = Option.some(placement);
    const { x, y, pointer } = positionTooltip({ target, size, placement });
    hint.dataset["side"] = placement.side;
    hint.style.left = x + "px";
    hint.style.top = y + "px";
    hint.style.setProperty("--pointer", pointer + "px");
  }

  function show(button: HTMLElement) {
    if (isActive(button)) return;
    dismiss();
    maybeActive = Option.some(button);
    const { title, content, side } = tooltipOf(button);
    button.setAttribute("aria-describedby", hint.id);
    // The width limit follows the side, so set it before measuring.
    hint.dataset["side"] = side;
    hint.replaceChildren(element("strong", "", title), content());
    hint.hidden = false;
    // The limit follows the canvas. Keep the one it opened with, so entering fullscreen never widens it off the screen.
    hint.style.maxWidth = getComputedStyle(hint).maxWidth;
    place();
  }

  // The handlers find their button through the event, so a live update can move them onto the button already shown.
  const buttonOf = (event: Event) =>
    Option.getOrThrow(Option.filter(Option.fromNullOr(event.currentTarget), (one): one is HTMLElement => one instanceof HTMLElement));
  function withTooltip(
    button: HTMLButtonElement,
    detail: Detail,
    { side, content }: Omit<Tooltip, "title"> = {
      side: "vertical",
      content: () => element("span", "", detail.description),
    },
  ) {
    button.type = "button";
    button.setAttribute("aria-label", badgeLabel(detail));
    tooltips.set(button, { title: detail.title, side, content });
    button.onpointerenter = (event) => {
      if (event.pointerType === "mouse" && !pinned) show(buttonOf(event));
    };
    button.onpointerleave = (event) => {
      const target = buttonOf(event);
      if (isActive(target) && !pinned && !target.matches(":focus-visible")) dismiss();
    };
    button.onfocus = (event) => {
      const target = buttonOf(event);
      if (pinned || !target.matches(":focus-visible")) return;
      show(target);
      viewport.reveal(hint);
    };
    button.onblur = (event) => {
      if (isActive(buttonOf(event)) && !pinned) dismiss();
    };
    button.onclick = (event) => {
      const target = buttonOf(event);
      if (isActive(target) && pinned) {
        dismiss();
        return;
      }
      show(target);
      pinned = true;
      hint.classList.add("pinned");
      viewport.reveal(hint);
    };
    return button;
  }

  function badge(name: SymbolName, type: string, detail: Detail) {
    const button = element("button", type === "effect" ? type : "badge " + type);
    button.dataset["icon"] = name;
    button.append(icon(name));
    return withTooltip(button, detail);
  }

  function modelStack(choices: readonly ModelReadout[]) {
    const button = element("button", "model-stack");
    for (const { symbol, active } of choices) {
      const logo = element("span", "badge model");
      logo.dataset["icon"] = symbol;
      if (active) logo.dataset["active"] = "true";
      logo.append(icon(symbol));
      button.append(logo);
    }
    const title = groupOf(choices);
    const description = choices.map(({ detail }) => badgeLabel(detail)).join(". ");
    return withTooltip(button, { title, description }, { side: "left", content: () => modelTable(choices) });
  }

  function clearTasks() {
    dialog.close();
    dialog.replaceChildren();
  }
  dialog.oncancel = (event) => {
    event.preventDefault();
    clearTasks();
  };
  dialog.onclose = () => {
    if (!dialog.open) dialog.replaceChildren();
  };
  function taskList({ label, maybeData, status, asOf }: TaskList) {
    const contents = element("dialog");
    const maybeCount = findTaskCount({ maybeData, status });
    const tasks = Option.getOrElse(
      Option.flatMap(maybeData, (data) => Option.fromNullishOr(data[status])),
      () => [],
    );
    const title = element("h2", "", taskCountText({ status, maybeValue: maybeCount }) + " now");
    title.id = "task-title";
    const path = element("div");
    path.append(element("span", "task-path", label), title);
    const close = element("button", "", "×");
    close.setAttribute("aria-label", "Close task list");
    close.autofocus = true;
    close.onclick = clearTasks;
    const header = element("header");
    header.append(path, close);
    const list = element("ul");
    contents.append(header, list);
    for (const task of tasks) {
      const row = element("li");
      const description = element("div");
      description.append(element("strong", "", task.title));
      if (task.title !== task.id) description.append(element("span", "task-id", task.id));
      const maybeDetails = Option.filter(Option.fromUndefinedOr(task.details), (text) => text.length > 0);
      if (Option.isSome(maybeDetails)) description.append(element("span", "task-path", maybeDetails.value));
      const age = element("span", "age", (status === "queued" ? "Waiting " : "Running ") + durationText(Math.max(0, asOf - task.since)));
      age.append(element("span", "", new Date(task.since).toLocaleString()));
      row.append(description, age);
      list.append(row);
    }
    if (Option.contains(maybeCount, 0)) contents.append(element("p", "empty", "No tasks are " + taskStatusLabel[status] + "."));
    else if (tasks.length === 0) contents.append(element("p", "empty", "Task details unavailable"));
    else
      for (const count of Option.toArray(maybeCount)) {
        if (count !== tasks.length) contents.append(element("p", "empty", "Showing " + tasks.length + " of " + count));
      }
    return contents;
  }
  function open(button: HTMLElement) {
    dismiss();
    maybeListed = Option.some(button);
    dialog.replaceChildren(...Array.from(taskList(tasksOf(button)).childNodes));
    dialog.showModal();
  }

  const count = (input: TaskList, className: string = input.status) => {
    const maybeValue = findTaskCount(input);
    const text = taskCountText({ status: input.status, maybeValue });
    const button = element("button", className, text);
    button.classList.toggle("zero", Option.contains(maybeValue, 0));
    button.disabled = Option.isNone(maybeValue);
    button.setAttribute("aria-label", input.label + " · In progress · " + text);
    button.setAttribute("aria-haspopup", "dialog");
    taskLists.set(button, input);
    button.onclick = (event) => open(buttonOf(event));
    return button;
  };

  dialog.onclick = (event) => {
    if (!isOn(event, dialog)) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) clearTasks();
  };
  /** Hand a redrawn element's details to the one it updates. */
  function adopt(current: Element, next: Element) {
    const maybeTooltip = Option.fromUndefinedOr(tooltips.get(next));
    if (Option.isSome(maybeTooltip)) tooltips.set(current, maybeTooltip.value);
    const maybeTasks = Option.fromUndefinedOr(taskLists.get(next));
    if (Option.isSome(maybeTasks)) taskLists.set(current, maybeTasks.value);
    if (isActive(current)) next.setAttribute("aria-describedby", hint.id);
  }

  /** Show the latest readings in whatever is open, once the diagram has its new positions. */
  function refresh() {
    if (Option.exists(maybeActive, (active) => !stage.contains(active))) dismiss();
    if (Option.isSome(maybeActive)) {
      const { title, content } = tooltipOf(maybeActive.value);
      const next = element("div");
      next.append(element("strong", "", title), content());
      reconcileChildren({ current: hint, next, adopt: adoptNothing });
      place();
    }
    if (!dialog.open || Option.isNone(maybeListed)) return;
    const listed = maybeListed.value;
    if (editor.contains(listed)) reconcileChildren({ current: dialog, next: taskList(tasksOf(listed)), adopt: adoptNothing });
    else clearTasks();
  }

  document.addEventListener(
    "keydown",
    (event) => {
      // One Escape closes one thing. An open tooltip comes before the panel or page around the diagram.
      if (event.key === "Escape" && !event.defaultPrevented && dismiss()) event.preventDefault();
    },
    { signal },
  );
  signal.addEventListener("abort", dismiss);
  // The viewport drops the click that ends a pan or pinch, and its toolbar only changes how the diagram is seen.
  document.addEventListener(
    "click",
    (event) => {
      if (!pinned) return;
      const path = event.composedPath();
      const inside = (selector: string) => path.some((node) => node instanceof Element && node.matches(selector));
      const onActive = Option.exists(maybeActive, (active) => path.includes(active));
      if (!onActive && !path.includes(hint) && !inside(".toolbar")) dismiss();
    },
    { signal },
  );
  /** The element whose tooltip the reader opened. */
  const openedBy = () => Option.filter(maybeActive, () => pinned);
  return { badge, modelStack, count, dismiss, clearTasks, adopt, refresh, openedBy };
}
