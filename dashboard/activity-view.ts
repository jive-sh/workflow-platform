import { Array as Arr, Option } from "effect";
import { activityRuntimeOf } from "../src/activity-parts";
import type { ActivityData, ActivitySelection, ActivityView, VisibleRange } from "./activity";
import { activityCard, reading, taskOutline } from "./activity-card";
import { activityDetails } from "./activity-details";
import { finishedReads, pageClock } from "./activity-finished";
import { activityFullscreen } from "./activity-fullscreen";
import { activityGraph, layoutActivity } from "./activity-graph";
import { activityLegend, diagramFrame, element } from "./activity-legend";
import { drawLines, routeSelection } from "./activity-lines";
import { modelPanelsHtml } from "./activity-model-panels";
import { periods, statisticLabel, statistics, type Filters } from "./activity-readings";
import { adoptNothing, reconcile, reconcileChildren } from "./activity-reconcile";
import { activityViewport } from "./activity-viewport";
import { findIn, parentOf } from "./dom";
import type { DiagramPanGroup } from "./linked-panning";

type Control = Pick<HTMLElement, "hidden">;

/** The controls a diagram shows: none without a snapshot, and those of a period only over finished tasks. */
export function showActivityControls(
  { context, settings, units }: { context: Control; settings: Control; units: Control },
  maybeMode: Option.Option<Filters["mode"]>,
) {
  context.hidden = Option.isNone(maybeMode);
  settings.hidden = units.hidden = !Option.contains(maybeMode, "finished");
}

interface Shown {
  readonly flow: HTMLElement;
  readonly boxes: Map<string, HTMLElement>;
  readonly layout: string;
  readonly lines: AbortController;
}

export function renderActivity({
  host,
  data: initial,
  panGroup,
  maybeVisibleRange,
  startsFullscreen,
  maybeOverlay,
  maybeOnFullscreenChange,
}: {
  host: HTMLElement;
  data: ActivityData;
  panGroup: DiagramPanGroup;
  maybeVisibleRange: Option.Option<VisibleRange>;
  startsFullscreen: boolean;
  maybeOverlay: Option.Option<HTMLElement>;
  maybeOnFullscreenChange: Option.Option<(expanded: boolean) => Promise<void>>;
}): ActivityView {
  let data = initial;
  const filters: Filters = { metric: "time", stat: "p90", hours: 24, mode: "now" };
  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  const frame = diagramFrame(host);
  const { editor } = frame;
  const legend = activityLegend(Option.some({ signal, maybeVisibleRange }));
  const heading = element("div", "diagram-heading");
  heading.append(legend.toolbar, legend.key);
  const settings = element("div", "settings");
  const context = element("div", "context");
  const summary = element("div", "workflow-summary");
  const units = element("span");
  units.id = "units";
  units.setAttribute("aria-live", "polite");
  const canvas = element("section", "canvas");
  const modelPanels = element("div", "model-panels");
  modelPanels.innerHTML = modelPanelsHtml(data);
  const definition = element("details");
  definition.id = "definition";
  const source = element("pre");
  definition.append(element("summary", "", "View definition"), source);
  editor.append(heading, context, settings, summary, canvas, modelPanels, definition);
  const viewport = activityViewport({ canvas, signal, group: panGroup, maybeVisibleRange });
  const details = activityDetails({ editor, signal, viewport });
  legend.toolbar.insertBefore(viewport.controls, legend.toggle);
  activityFullscreen({ host, editor, toolbar: legend.toolbar, signal, startsFullscreen, maybeOverlay, maybeOnFullscreenChange });
  const selection = routeSelection();
  let selected = "";
  let sequence = 0;
  let width = 0;
  /** The canvas size an open model panel last took its room from. */
  let fittedSize = "";
  /** Once the layout stands after a resize, such as entering fullscreen, an open model panel takes the room the canvas now has. */
  function refitToCanvas() {
    const size = canvas.clientWidth + " by " + canvas.clientHeight;
    if (size === fittedSize) return;
    fittedSize = size;
    details.refit();
  }
  /** The diagram on screen. Later readings update these elements in place. */
  let maybeShown = Option.none<Shown>();
  /** The finished figures, read while they show when the host gives a reader. */
  const finished = finishedReads({
    read: (asOf) =>
      Option.match(data.maybeReadFinished, {
        onNone: () => Promise.reject(new Error("the host gives no reader of finished figures")),
        onSome: (readFinished) => readFinished(asOf),
      }),
    onChange: () => draw(),
    now: () => Date.now(),
    ...pageClock(),
    signal,
  });

  /** What is drawn: the host's data, with the finished figures read here where the host gives a reader. */
  function shownData(): ActivityData {
    if (Option.isNone(data.maybeReadFinished)) return data;
    const maybeRuntime = Option.map(data.maybeRuntime, (runtime) => activityRuntimeOf({ asOf: runtime.asOf, now: runtime, maybeFinished: finished.latest() }));
    return { ...data, maybeRuntime };
  }

  /** Move new content onto the cards already shown, keeping each one's position, trace and open tooltip. */
  function updateBoxes({ flow, boxes }: { flow: HTMLElement; boxes: Map<string, HTMLElement> }, next: Map<string, HTMLElement>) {
    for (const [id, box] of boxes)
      if (!next.has(id)) {
        box.remove();
        boxes.delete(id);
      }
    for (const [id, box] of next) {
      const maybeCurrent = Option.fromUndefinedOr(boxes.get(id));
      if (Option.isNone(maybeCurrent)) {
        boxes.set(id, box);
        flow.append(box);
        continue;
      }
      const current = maybeCurrent.value;
      box.style.left = current.style.left;
      box.style.top = current.style.top;
      reconcile({
        current,
        next: box,
        adopt(from, to) {
          to.classList.toggle("traced", from.classList.contains("traced"));
          if (!to.classList.length) to.removeAttribute("class");
          details.adopt(from, to);
        },
      });
    }
  }

  function select(selection: ActivitySelection) {
    selected = selected === selection.key ? "" : selection.key;
    for (const node of Array.from(canvas.querySelectorAll<HTMLElement>(".activity"))) {
      const isSelected = Option.contains(Option.fromUndefinedOr(node.dataset["key"]), selected);
      for (const copy of Option.toArray(findIn(node, ".copy"))) copy.setAttribute("aria-pressed", String(isSelected));
    }
    const maybeOpen = Option.orElse(data.maybeOnSelect, () => data.maybeOnComment);
    if (Option.isSome(maybeOpen)) maybeOpen.value(selection);
  }

  function updateSummary(...content: HTMLElement[]) {
    const next = element("div");
    next.append(...content);
    reconcileChildren({ current: summary, next, adopt: details.adopt });
  }

  function draw() {
    if (signal.aborted) return;
    const generation = ++sequence;
    const { hours, metric, mode } = filters;
    finished.show(Option.isSome(data.maybeReadFinished) && Option.isSome(data.maybeRuntime) && mode === "finished");
    const shown = shownData();
    const { workflow, maybeRuntime } = shown;
    frame.theme(data.theme);
    legend.title.textContent = workflow.title;
    legend.toggle.hidden = !data.showLegend;
    if (legend.toggle.hidden) legend.close();
    canvas.setAttribute("aria-label", workflow.title);
    source.textContent = JSON.stringify(workflow, (_key, value: unknown) => value, 2);
    showActivityControls({ context, settings, units }, Option.as(maybeRuntime, mode));
    if (Option.isNone(maybeRuntime)) {
      updateSummary(element("span", "missing", "Task counts and metrics unavailable"));
    } else if (mode === "now") {
      const runtime = maybeRuntime.value;
      const totals = element("div", "totals");
      for (const status of ["queued", "running"] as const) {
        totals.append(details.count({ label: workflow.title, maybeData: Option.some(runtime.workflow), status, asOf: runtime.asOf }, "workflow-count"));
      }
      updateSummary(element("strong", "", "Whole workflow"), totals);
    } else {
      units.textContent = {
        time: "Step time on cards · Waiting time on arrows",
        cpu: "CPU time for completed tasks",
        usage: "Usage by model and subscription window",
      }[metric];
      const maybeWindow = Option.fromUndefinedOr(maybeRuntime.value.workflow.windows[hours]);
      const maybeCompleted = Option.flatMap(maybeWindow, (window) => Option.fromNullishOr(window.completed));
      const totals = element(
        "div",
        "totals",
        Option.match(maybeCompleted, {
          onNone: () => (Option.isNone(finished.latest()) && finished.isReading() ? "Reading finished tasks…" : "Finished unavailable"),
          onSome: (completed) => completed + " finished",
        }),
      );
      updateSummary(element("strong", "", "Whole workflow · " + periods[hours]), totals, reading(filters, maybeWindow));
    }
    width = canvas.clientWidth;
    if (!width) return;
    const flow = element("div", "flow measuring");
    const cardWidth = Math.min(308, Math.max(138, width - 42));
    flow.style.setProperty("--card", cardWidth + "px");
    flow.style.setProperty("--lane", Math.min(272, Math.max(132, Math.floor((width - 48) / 2))) + "px");
    const graph = activityGraph(workflow);
    const { nodes, connections } = graph;
    const boxes = new Map<string, HTMLElement>();
    for (const [id, shape] of nodes) {
      const box = activityCard(shape, { data: shown, filters, details, selected, select });
      boxes.set(id, box);
      flow.append(box);
    }
    for (const measured of Option.toArray(findIn(canvas, ".measuring"))) measured.remove();
    canvas.append(flow);
    // Fit every exit in one row. The left corner stays clear for the comment control.
    const rails = Array.from(flow.querySelectorAll<HTMLElement>(".outcomes"), (rail) => {
      const card = parentOf(rail);
      const { width, height } = rail.getBoundingClientRect();
      const commentWidth = Option.match(findIn(card, ":scope > .comment"), { onNone: () => 0, onSome: (comment) => comment.offsetWidth });
      // A short branch may need to widen for the count and time. Usage rows wrap inside the badge.
      const badgeRoom = Option.match(findIn(card, ".step-count.finished"), {
        onNone: () => 0,
        onSome: (badge) => card.getBoundingClientRect().right - badge.getBoundingClientRect().left + 12,
      });
      return { card, width, height, commentWidth, badgeRoom };
    });
    for (const { card, width, height, commentWidth, badgeRoom } of rails) {
      card.style.minWidth = Math.max(width + Math.max(32, commentWidth) + 20, 2 * badgeRoom) + "px";
      parentOf(card).style.setProperty("--outcome-half", height / 2 + "px");
    }
    for (const badges of Array.from(flow.querySelectorAll<HTMLElement>(".badges"))) {
      const card = parentOf(badges);
      const countHeight = Option.match(findIn(card, ".step-count"), { onNone: () => 0, onSome: (count) => count.offsetHeight });
      // The model stack sits beside the title and ends above the comment button.
      const maybeStack = findIn(badges, ".model-stack");
      if (Option.isSome(maybeStack)) card.style.minHeight = badges.offsetHeight + 8 + "px";
      const headingHeight = Option.match(maybeStack, { onNone: () => badges.offsetHeight, onSome: (stack) => stack.offsetTop });
      card.style.setProperty("--badge-room", Math.max(headingHeight, countHeight) - 6 + "px");
    }
    const measured = Array.from(boxes, ([id, box]) => {
      const bounds = box.getBoundingClientRect();
      // Measure before viewport transforms so even wrapped labels leave from their exact tips.
      const tips = Array.from(box.querySelectorAll(".outcome > svg"), (tip) => tip.getBoundingClientRect());
      const exits = tips.map((tip) => tip.left + tip.width / 2 - bounds.left);
      const { bottom } = Option.getOrElse(Arr.head(tips), () => bounds);
      return { id, width: bounds.width, height: bottom - bounds.top, exits };
    });
    const outlines = rails.map(({ card }) => ({
      card,
      path: taskOutline(card.getBoundingClientRect()),
    }));
    for (const { card, path } of outlines) {
      card.insertAdjacentHTML("afterbegin", `<svg class="task-outline" aria-hidden="true"><path d="${path}"/></svg>`);
    }
    const geometry = JSON.stringify({ measured, connections });
    const maybeSame = Option.filter(maybeShown, ({ layout }) => layout === geometry);
    if (Option.isSome(maybeSame)) {
      updateBoxes(maybeSame.value, boxes);
      flow.remove();
      details.refresh();
      refitToCanvas();
      return;
    }
    layoutActivity({ boxes: measured, connections })
      .then((layout) => {
        if (signal.aborted || generation !== sequence) return;
        const showLayout = () => {
          const lines = new AbortController();
          const current = Option.match(maybeShown, {
            onNone: () => ({ flow, boxes, layout: geometry, lines }),
            onSome: (shown) => {
              shown.lines.abort();
              updateBoxes(shown, boxes);
              shown.flow.style.cssText = flow.style.cssText;
              flow.remove();
              return { ...shown, layout: geometry, lines };
            },
          });
          maybeShown = Option.some(current);
          // ELK leaves these out only of a graph it hasn't placed. An empty length leaves an element where the page puts it.
          const pixels = (maybeLength: Option.Option<number>) => Option.match(maybeLength, { onNone: () => "", onSome: (length) => length + "px" });
          current.flow.style.width = pixels(Option.fromUndefinedOr(layout.width));
          current.flow.style.height = pixels(Option.fromUndefinedOr(layout.height));
          for (const positioned of Option.getOrElse(Option.fromUndefinedOr(layout.children), () => [])) {
            const box = Option.getOrThrow(Option.fromUndefinedOr(current.boxes.get(positioned.id)));
            box.style.left = pixels(Option.fromUndefinedOr(positioned.x));
            box.style.top = pixels(Option.fromUndefinedOr(positioned.y));
          }
          drawLines({ canvas, flow: current.flow, boxes: current.boxes, layout, graph, selection, signal: lines.signal });
          viewport.show(current.flow);
        };
        // A wider canvas spreads the lanes. Keep an open tooltip in place while they move.
        viewport.hold({ maybeTarget: details.openedBy(), change: showLayout });
        details.refresh();
        // After the layout, whose move to the start would otherwise drop the measurement.
        refitToCanvas();
      })
      .catch(() => {
        if (signal.aborted || generation !== sequence) return;
        clearDiagram();
        canvas.replaceChildren(element("p", "empty", "Diagram unavailable"));
      });
  }

  function clearDiagram() {
    details.dismiss();
    details.clearTasks();
    if (Option.isSome(maybeShown)) maybeShown.value.lines.abort();
    maybeShown = Option.none();
  }

  function controls<Key extends keyof Filters>(key: Key, title: string, choices: readonly Filters[Key][], label: (choice: Filters[Key]) => string) {
    const group = element("div", "segmented");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", title);
    group.dataset["control"] = key;
    for (const value of choices) {
      const button = element("button", "", label(value));
      // Keep the original selector for hosts that automate the second tab.
      button.dataset[key] = key === "mode" && value === "finished" ? "arrivals" : String(value);
      if (key === "mode")
        button.setAttribute(
          "aria-description",
          value === "now"
            ? "Inspect tasks waiting or running now, regardless of when they started."
            : "Show counts, percentages and statistics for tasks that finished the workflow in the selected period.",
        );
      button.setAttribute("aria-pressed", String(filters[key] === value));
      button.onclick = () => {
        filters[key] = value;
        group.querySelectorAll("button").forEach((item) => item.setAttribute("aria-pressed", String(item === button)));
        draw();
      };
      group.append(button);
    }
    const container = key === "mode" ? context : settings;
    container.append(group);
  }
  controls("metric", "Metric", ["time", "usage", "cpu"], (value) => ({ time: "Time", usage: "Usage", cpu: "CPU" })[value]);
  controls("stat", "Statistic", statistics, statisticLabel);
  controls("hours", "Lookback", [1, 24, 168], (value) => periods[value]);
  controls("mode", "Diagram counts", ["now", "finished"], (value) => (value === "now" ? "In progress" : "Finished"));
  context.append(units);
  const resize = new ResizeObserver(() => {
    // A new width lays the diagram out again, which refits an open model panel when it is done.
    if (width !== canvas.clientWidth) draw();
    else refitToCanvas();
  });
  resize.observe(canvas);
  draw();
  return {
    scroller: canvas,
    dismiss() {
      if (Option.isSome(findIn(editor, "#tasks[open]"))) details.clearTasks();
      else if (legend.key.hidden) details.dismiss();
      else legend.close();
    },
    update(next) {
      const isAnotherWorkflow = next.workflow.id !== data.workflow.id;
      if (isAnotherWorkflow) {
        clearDiagram();
        viewport.clear();
        selection.select([]);
        selected = "";
      }
      data = next;
      if (isAnotherWorkflow) finished.reset();
      const panels = element("div");
      panels.innerHTML = modelPanelsHtml(data);
      reconcileChildren({ current: modelPanels, next: panels, adopt: adoptNothing });
      draw();
    },
    setCommentCounts(commentCounts) {
      data = { ...data, commentCounts };
      draw();
    },
    destroy() {
      lifecycle.abort();
      resize.disconnect();
      details.clearTasks();
      frame.destroy();
    },
  };
}
