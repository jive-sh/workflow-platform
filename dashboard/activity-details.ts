import { Array as Arr, Option } from "effect";
import type { ActivityMeasurements } from "../src/activity";
import { element, type Detail } from "./activity-legend";
import type { ModelReadout } from "./activity-models";
import { durationText, findTaskCount, taskCountText, taskStatusLabel, type TaskStatus } from "./activity-readings";
import { icon, type SymbolName } from "./activity-icons";
import { subscriptionUsageHtml } from "./activity-usage-table";
import { adoptNothing, reconcileChildren } from "./activity-reconcile";
import { placeTooltip, positionStackTooltip, positionTooltip, refitStackView, tooltipMargin, type Box, type TooltipPlacement } from "./activity-tooltip";
import type { activityViewport } from "./activity-viewport";
import { findIn, isOn, isSame, parentOf } from "./dom";

interface TaskList {
  label: string;
  maybeData: Option.Option<ActivityMeasurements>;
  status: TaskStatus;
  asOf: number;
}

export const badgeLabel = ({ title, description }: Detail) => title + ". " + description.replaceAll("\n", ". ");

const stackOf = (button: HTMLElement) => Option.fromNullOr(button.closest<HTMLElement>(".model-stack"));
const sameStack = (button: HTMLElement, other: Element) =>
  Option.exists(stackOf(button), (stack) => Option.exists(Option.fromNullOr(other.closest(".model")), (chip) => stack.contains(chip)));

interface Tooltip {
  readonly title: string;
  readonly content: () => HTMLElement;
}

export function activityDetails({
  editor,
  signal,
  viewport,
}: {
  editor: HTMLElement;
  signal: AbortSignal;
  viewport: Pick<ReturnType<typeof activityViewport>, "stage" | "region" | "canvasRegion" | "inspectRegion" | "reveal">;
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
  let maybeStackPlacement = Option.none<{ element: HTMLElement; relativeView: Box; openingHeight: number; maybeSide: Option.Option<"above" | "below"> }>();
  let maybePinned = Option.none<HTMLElement>();
  /** The element whose tasks are listed. */
  let maybeListed = Option.none<HTMLElement>();
  const isActive = (element: Element) => isSame(maybeActive, element);
  const tooltipOf = (element: Element) => Option.getOrThrow(Option.fromUndefinedOr(tooltips.get(element)));
  const tasksOf = (element: Element) => Option.getOrThrow(Option.fromUndefinedOr(taskLists.get(element)));
  const stackGeometry = (element: HTMLElement) => {
    const stack = viewport.region(element.getBoundingClientRect());
    const label = Option.getOrThrow(findIn(parentOf(element), ".model-group-label"));
    return { stack, labelTop: viewport.region(label.getBoundingClientRect()).y };
  };

  /** Close the tooltip. The result says whether one was open. */
  function dismiss() {
    if (Option.isNone(maybeActive)) return false;
    maybeActive.value.removeAttribute("aria-describedby");
    maybeActive = Option.none();
    maybePlacement = Option.none();
    maybeStackPlacement = Option.none();
    maybePinned = Option.none();
    hint.hidden = true;
    hint.style.removeProperty("max-width");
    hint.style.removeProperty("max-height");
    hint.classList.remove("pinned");
    hint.replaceChildren();
    return true;
  }

  function place() {
    if (Option.isNone(maybeActive)) return;
    // offsetWidth rounds to whole pixels, which would shift the triangle off its element.
    const shown = viewport.region(hint.getBoundingClientRect());
    // A model panel is as tall as all its lines, with those the room it last had hid, so it grows when it has more room.
    // Measuring them in place keeps where the reader scrolled it to.
    const hidden = Option.match(findIn(hint, ".subscription-usage"), { onNone: () => 0, onSome: (usage) => usage.scrollHeight - usage.clientHeight });
    const size = { width: shown.width, height: shown.height + hidden };
    const target = viewport.region(maybeActive.value.getBoundingClientRect());
    if (Option.isSome(maybeStackPlacement)) {
      const placement = maybeStackPlacement.value;
      const { element, relativeView, openingHeight, maybeSide } = placement;
      const { stack, labelTop } = stackGeometry(element);
      const view = { ...relativeView, x: relativeView.x + stack.x, y: relativeView.y + stack.y };
      const panel = positionStackTooltip({ stack, labelTop, chip: target, size, view, openingHeight, maybeSide });
      if (panel.side === "above" || panel.side === "below") maybeStackPlacement = Option.some({ ...placement, maybeSide: Option.some(panel.side) });
      hint.style.maxHeight = panel.maxHeight + "px";
      position(panel);
      return;
    }
    const placement = Option.getOrElse(maybePlacement, () => placeTooltip({ target, size, view: viewport.canvasRegion() }));
    maybePlacement = Option.some(placement);
    position({ ...positionTooltip({ target, size, placement }), side: placement.side });
  }

  function position({ side, x, y, pointer }: { side: string; x: number; y: number; pointer: number }) {
    hint.dataset["side"] = side;
    hint.style.left = x + "px";
    hint.style.top = y + "px";
    hint.style.setProperty("--pointer", pointer + "px");
  }

  function show(button: HTMLElement) {
    if (isActive(button)) return;
    const maybePrevious = Option.filter(maybeActive, (active) => sameStack(button, active));
    if (Option.isSome(maybePrevious)) maybePrevious.value.removeAttribute("aria-describedby");
    else dismiss();
    maybeActive = Option.some(button);
    const { title, content } = tooltipOf(button);
    button.setAttribute("aria-describedby", hint.id);
    hint.replaceChildren(element("strong", "", title), content());
    hint.hidden = false;
    const maybeStack = stackOf(button);
    if (Option.isSome(maybeStack)) {
      const fit = (view: Box) => {
        if (!isActive(button)) return;
        hint.style.maxWidth = Math.max(0, view.width - 2 * tooltipMargin) + "px";
        hint.style.removeProperty("max-height");
        const openingHeight = Option.match(maybeStackPlacement, {
          onNone: () => viewport.region(hint.getBoundingClientRect()).height,
          onSome: (previous) => previous.openingHeight,
        });
        const maybeSide = Option.flatMap(maybeStackPlacement, (previous) => previous.maybeSide);
        // The layout can move the whole stack when the diagram enters fullscreen.
        const stack = viewport.region(maybeStack.value.getBoundingClientRect());
        const relativeView = { ...view, x: view.x - stack.x, y: view.y - stack.y };
        maybeStackPlacement = Option.some({ element: maybeStack.value, relativeView, openingHeight, maybeSide });
        place();
      };
      fit(viewport.canvasRegion());
      viewport.inspectRegion(fit);
      return;
    }
    // Preserve the opening width when entering fullscreen.
    hint.style.maxWidth = getComputedStyle(hint).maxWidth;
    place();
  }

  /** The canvas changed size: an open model panel takes the room it now has above and below while its stack is in view. */
  function refit() {
    if (Option.isNone(maybeActive) || Option.isNone(maybeStackPlacement)) return;
    const button = maybeActive.value;
    viewport.inspectRegion((view) => {
      if (!isActive(button) || Option.isNone(maybeStackPlacement)) return;
      const opened = maybeStackPlacement.value;
      const { stack, labelTop } = stackGeometry(opened.element);
      const chip = viewport.region(button.getBoundingClientRect());
      const relativeView = refitStackView({ relativeView: opened.relativeView, stack, labelTop, chip, view });
      if (relativeView === opened.relativeView) return;
      maybeStackPlacement = Option.some({ ...opened, relativeView });
      place();
    });
  }

  function inspect(button: HTMLElement) {
    show(button);
    if (Option.isNone(maybeStackPlacement)) viewport.reveal(hint);
  }

  function canPreview(button: HTMLElement) {
    return Option.isNone(maybePinned) || sameStack(button, maybePinned.value);
  }

  function endPreview(event: PointerEvent | FocusEvent) {
    const button = buttonOf(event);
    const maybeNext = Option.fromNullOr(event.relatedTarget);
    if (!isActive(button) || Option.exists(maybeNext, (next) => next instanceof Element && sameStack(button, next))) return;
    if (event.type === "pointerleave") {
      if (button.matches(":focus-visible")) return;
      const maybeFocused = Option.flatMap(stackOf(button), (stack) => findIn(stack, ".model:focus-visible"));
      if (Option.isSome(maybeFocused)) return show(maybeFocused.value);
    }
    if (Option.isSome(maybePinned)) show(maybePinned.value);
    else dismiss();
  }

  // The handlers find their button through the event, so a live update can move them onto the button already shown.
  const buttonOf = (event: Event) =>
    Option.getOrThrow(Option.filter(Option.fromNullOr(event.currentTarget), (one): one is HTMLElement => one instanceof HTMLElement));
  function withTooltip(
    button: HTMLButtonElement,
    detail: Detail,
    tooltip: Tooltip = {
      title: detail.title,
      content: () => element("span", "", detail.description),
    },
  ) {
    button.type = "button";
    button.setAttribute("aria-label", badgeLabel(detail));
    tooltips.set(button, tooltip);
    button.onpointerenter = (event) => {
      const target = buttonOf(event);
      if (event.pointerType === "mouse" && canPreview(target)) show(target);
    };
    button.onpointerleave = endPreview;
    button.onfocus = (event) => {
      const target = buttonOf(event);
      if (!canPreview(target) || !target.matches(":focus-visible")) return;
      inspect(target);
    };
    button.onblur = endPreview;
    button.onclick = (event) => {
      const target = buttonOf(event);
      if (isSame(maybePinned, target)) {
        dismiss();
        return;
      }
      inspect(target);
      maybePinned = Option.some(target);
      hint.classList.add("pinned");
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
    const stack = element("div", "model-stack");
    const group = Option.getOrThrow(Arr.head(choices)).group;
    const title = choices.length + (choices.length === 1 ? " model" : " models");
    const label = element("span", "model-group-label", group);
    label.setAttribute("aria-hidden", "true");
    stack.setAttribute("role", "group");
    stack.setAttribute("aria-label", group + " · " + title);
    const models = choices.map(({ model }) => model);
    for (const [index, { symbol, active, detail, model }] of choices.entries()) {
      const chip = element("button", "badge model");
      chip.dataset["icon"] = symbol;
      // A report's subscription numbers are local to that report. Keep a pin on the same public choice across redraws.
      chip.dataset["choice"] = JSON.stringify([group, model.name, Option.getOrElse(Option.fromUndefinedOr(model.connector), () => "")]);
      chip.style.setProperty("--priority", String(-index));
      if (active) chip.dataset["active"] = "true";
      chip.append(icon(symbol));
      stack.append(
        withTooltip(chip, detail, {
          title,
          content() {
            const usage = element("div", "subscription-usage");
            usage.innerHTML = subscriptionUsageHtml({ choices: models, model, now: Date.now() });
            return usage;
          },
        }),
      );
    }
    return { label, stack };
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
    if (Option.exists(maybeActive, (active) => !stage.contains(active)) || Option.exists(maybePinned, (pin) => !stage.contains(pin))) dismiss();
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
      if (Option.isNone(maybePinned)) return;
      const path = event.composedPath();
      const inside = (selector: string) => path.some((node) => node instanceof Element && node.matches(selector));
      const onActive = Option.exists(maybeActive, (active) => path.includes(active));
      if (!onActive && !path.includes(hint) && !inside(".toolbar")) dismiss();
    },
    { signal },
  );
  /** The element whose tooltip the reader opened. */
  const openedBy = () => Option.map(maybePinned, (button) => Option.getOrElse(stackOf(button), () => button));
  return { badge, modelStack, count, dismiss, clearTasks, adopt, refresh, refit, openedBy };
}
