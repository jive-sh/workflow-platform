import { Option, Record } from "effect";
import type { ActivityEffect, ActivityInput, ActivityMeasurements, ActivityModel, ActivityNode, ActivityWindow } from "../src/activity";
import type { ActivityData, ActivitySelection } from "./activity";
import type { ActivityShape } from "./activity-graph";
import type { activityDetails } from "./activity-details";
import { findFinishedWindow, historicalCount } from "./activity-history";
import { element, kinds, mergeIcon, outcomeTip, type Detail } from "./activity-legend";
import { modelProvider, modelsOf, stepModelReadouts } from "./activity-models";
import { figureOf, timing, usageLine, type Filters } from "./activity-readings";
import { findDifferenceMark } from "./compare";
import { isOn, isWithin, targetOf } from "./dom";

const inputDetail = (input: ActivityInput): Detail => {
  switch (input.name) {
    case "event":
      return { title: input.resource, description: input.eventTypes.join(" · ") };
    case "timer":
      return { title: "Timer", description: input.schedule };
    case "enqueue":
      return { title: "Direct enqueueing enabled", description: "A caller can add a task directly." };
  }
};

export const effectDetail = (effect: ActivityEffect) => {
  if (effect.op === "enqueue")
    return {
      symbol: "send" as const,
      label: "Enqueue",
      target: effect.target,
      description: "Add a task to another workflow and continue without waiting.",
    };
  return { symbol: effect.op, label: effect.name, target: effect.resource, description: effect.op === "action" ? "Resource action" : "Resource event" };
};

const measurementClass = (maybeFigure: Option.Option<number>) => (Option.isSome(maybeFigure) ? "measurement" : "measurement missing");

export function reading(filters: Filters, maybeWindow: Option.Option<ActivityWindow>, configured: readonly ActivityModel[] = []) {
  const { metric, stat } = filters;
  if (metric !== "usage") {
    const maybeStats = Option.flatMap(maybeWindow, (window) => Option.fromNullishOr(window[metric]));
    return element("span", measurementClass(Option.flatMap(maybeStats, (stats) => figureOf(stats, stat))), timing({ maybeStats, stat }));
  }
  const usage = element("div", "usage");
  const maybeRows = Option.flatMap(maybeWindow, (window) => Option.fromNullishOr(window.usage));
  if (Option.isNone(maybeRows) && configured.length > 0) {
    for (const model of configured) {
      const { provider } = modelProvider(model);
      usage.append(element("span", "usage-row missing", "Configured · " + provider + " · " + model.name + " · Not measured"));
    }
    return usage;
  }
  const rows = Option.getOrElse(maybeRows, () => []);
  if (rows.length === 0) usage.append(element("span", "missing", Option.isSome(maybeRows) ? "No usage" : "Usage not measured"));
  for (const row of rows) {
    const { model, account, amount } = usageLine({ row, stat });
    const item = element("div", "usage-row");
    const label = element("div", "", model);
    if (account) label.append(element("span", "account", account));
    item.append(label, element("span", measurementClass(figureOf(row.stats, stat)), amount));
    usage.append(item);
  }
  return usage;
}

export const taskIntake = 8;

/** The layout includes the peak in the wrapper, above the card's own content box. */
export function taskOutline({ width, height }: { width: number; height: number }) {
  const mid = width / 2;
  const radius = 13;
  return (
    `M${radius} 0 H${mid - taskIntake} L${mid} ${-taskIntake} L${mid + taskIntake} 0 H${width - radius}` +
    ` Q${width} 0 ${width} ${radius} V${height - radius} Q${width} ${height} ${width - radius} ${height}` +
    ` H${radius} Q0 ${height} 0 ${height - radius} V${radius} Q0 0 ${radius} 0 Z`
  );
}

const commentBubble =
  '<svg aria-hidden="true" width="20" height="20" viewBox="-10 -10 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M-6 -6h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-7l-5 3v-3a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2Z"/></svg>';

/** The comments of an element: where the host takes comments, each step has a control, and any other element that has some. */
export const findCommentControl = ({
  selection,
  commentCounts,
  maybeOnComment,
}: Pick<ActivityData, "commentCounts" | "maybeOnComment"> & {
  selection: ActivitySelection;
}) => {
  const count = Option.getOrElse(Option.fromUndefinedOr(commentCounts.get(selection.key)), () => 0);
  return Option.map(
    Option.filter(maybeOnComment, () => count > 0 || selection.key.startsWith("step:")),
    (onComment) => ({
      text: count ? String(count) : "",
      label: selection.label + " · " + count + (count === 1 ? " comment" : " comments"),
      open: () => onComment(selection),
    }),
  );
};

interface Scene {
  data: ActivityData;
  filters: Filters;
  details: ReturnType<typeof activityDetails>;
  selected: string;
  select: (selection: ActivitySelection) => void;
}

/** An element's id in its graph, which the diagram may have had to change to tell two apart. */
const idOf = (node: Pick<ActivityNode, "id" | "originalId">) => Option.getOrElse(Option.fromUndefinedOr(node.originalId), () => node.id);

export function activityCard(shape: ActivityShape, scene: Scene): HTMLElement {
  const { data, filters, details } = scene;
  const { workflow, maybeRuntime } = data;
  const { hours, stat, metric, mode } = filters;
  /** A place's tasks, as a snapshot has them. */
  const measuredAt = (places: Readonly<Record<string, ActivityMeasurements>>, id: string) => Record.get(places, id);
  const annotate = (node: HTMLElement, target: HTMLElement, key: ActivitySelection["key"], label: string) => {
    const selection = { workflow: workflow.id, key, label };
    node.dataset["key"] = key;
    const task = key.startsWith("step:");
    const maybeCompared = Option.flatMap(data.maybeCompare, ({ differences, side }) =>
      Option.flatMap(Option.fromUndefinedOr(differences.get(key)), (difference) => findDifferenceMark({ difference, side })),
    );
    const maybeOwn = Option.map(Option.fromUndefinedOr(data.differences.get(key)), (own) => ({
      tag: own.toUpperCase(),
      marker: "jive-" + (own === "new" ? "added" : own),
    }));
    const maybeMark = Option.orElse(maybeCompared, () => maybeOwn);
    const annotation = element("div", "annotation");
    if (Option.isSome(maybeMark)) {
      node.classList.add(maybeMark.value.marker);
      const tag = element("span", "mark", maybeMark.value.tag);
      if (task) target.after(tag);
      else annotation.append(tag);
    }
    const maybeControl = findCommentControl({ ...data, selection });
    if (Option.isSome(maybeControl)) {
      const control = maybeControl.value;
      const comments = element("button", "comment", control.text);
      comments.setAttribute("aria-label", control.label);
      comments.onclick = control.open;
      if (task) {
        comments.insertAdjacentHTML("afterbegin", commentBubble);
        node.append(comments);
      } else annotation.append(comments);
    }
    const wrapper = element("div", "placed");
    if (task) wrapper.style.paddingTop = taskIntake + "px";
    wrapper.append(node);
    if (annotation.childElementCount) wrapper.append(annotation);
    if (Option.isSome(data.maybeOnSelect) || Option.isSome(data.maybeOnComment) || target.classList.contains("copy")) {
      if (!(target instanceof HTMLButtonElement)) {
        target.tabIndex = 0;
        target.setAttribute("role", "button");
        target.onkeydown = (event) => {
          if (isOn(event, target) && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            target.click();
          }
        };
      }
      target.setAttribute("aria-label", label);
      target.classList.add("inspect");
      target.onclick = (event) => {
        const isOnButton = Option.exists(targetOf(event), (one) => isWithin(one, "button"));
        if (isOnButton && !(target instanceof HTMLButtonElement)) return;
        scene.select(selection);
      };
    }
    return wrapper;
  };

  switch (shape.kind) {
    case "start": {
      const area = element("div", "start-area");
      const dot = element("div", "start");
      dot.setAttribute("role", "img");
      dot.setAttribute("aria-label", "Start");
      const triggers = element("div", "triggers");
      const input = inputDetail(shape.input);
      triggers.append(details.badge(shape.input.name, "trigger", input));
      area.append(triggers, dot);
      return annotate(area, dot, `event:${idOf(shape.input)}`, input.title);
    }
    case "step": {
      const { step } = shape;
      const node = element("div", shape.branch ? "activity branch" : "activity");
      node.dataset["step"] = step.id;
      const badges = element("div", "badges");
      badges.append(
        details.badge(
          step.kind,
          "kind",
          Option.match(
            Option.filter(Option.fromUndefinedOr(step.workflow), (name) => name.length > 0),
            {
              onNone: () => kinds[step.kind],
              onSome: (name) => ({ title: "Run " + name, description: "Wait for this workflow to finish before continuing." }),
            },
          ),
        ),
      );
      const models = stepModelReadouts({ step, workflow, maybeRuntime });
      if (models.length) {
        const { label, stack } = details.modelStack(models);
        badges.append(label, stack);
      }
      node.append(badges);
      const copy = element("button", "copy");
      if (Option.isSome(maybeRuntime)) {
        const runtime = maybeRuntime.value;
        if (mode === "now") {
          node.append(
            details.count(
              {
                label: workflow.title + " › " + step.title,
                maybeData: measuredAt(runtime.steps, step.id),
                asOf: runtime.asOf,
                status: "running",
              },
              "step-count running",
            ),
          );
        } else {
          const selection = { runtime, hours, place: { kind: "step", id: step.id } } as const;
          const count = historicalCount(selection);
          const badge = element("div", "step-count finished");
          const measurement = reading(filters, findFinishedWindow(selection), modelsOf(step));
          measurement.classList.add("step-metric");
          badge.append(element("span", "visits", count), measurement);
          node.append(badge);
          copy.setAttribute("aria-description", "Finished tasks through this step: " + count);
        }
      }
      const id = idOf(step);
      copy.setAttribute("aria-pressed", String(scene.selected === "step:" + id));
      copy.append(element("strong", "name", step.title), element("span", "description", step.description));
      const effects = element("div", "effects");
      for (const effect of Option.getOrElse(Option.fromUndefinedOr(step.effects), () => [])) {
        const { symbol, label, target, description } = effectDetail(effect);
        const button = details.badge(symbol, "effect", { title: label + " · " + target, description });
        button.dataset["operation"] = effect.op;
        button.append(element("span", "verb", label), element("span", "target", target));
        effects.append(button);
      }
      node.append(copy, effects);
      const decisionKey = `decision:${id}` as const;
      const maybeQuestion = Option.filter(Option.fromUndefinedOr(step.question), (text) => text.length > 0);
      // Keep existing reviews attached to the original question, inside the task.
      const isReviewed =
        data.commentCounts.has(decisionKey) ||
        data.differences.has(decisionKey) ||
        Option.exists(data.maybeCompare, ({ differences }) => differences.has(decisionKey));
      if (shape.outcomes.length > 1 && (Option.isSome(maybeQuestion) || isReviewed)) {
        const question = Option.getOrElse(maybeQuestion, () => "Outcomes");
        const text = element("div", "question", question);
        node.append(annotate(text, text, decisionKey, question));
      }
      const outcomes = element("div", "outcomes");
      for (const { id, label } of shape.outcomes) {
        const button = element("button", "outcome", label);
        button.dataset["outcome"] = id;
        button.setAttribute("aria-label", step.title + " · " + label);
        button.onclick = () => scene.select({ workflow: workflow.id, key: `line:${id}`, label });
        outcomes.append(button);
      }
      // Legacy diagrams can omit their terminal edge entirely.
      if (!shape.outcomes.length) outcomes.append(element("span", "outcome", "Finished"));
      for (const badge of Array.from(outcomes.children)) badge.insertAdjacentHTML("beforeend", outcomeTip);
      node.append(outcomes);
      return annotate(node, copy, `step:${id}`, step.title);
    }
    case "merge": {
      const merge = mergeIcon(shape.inputs);
      merge.classList.add("merge");
      merge.setAttribute("role", "img");
      merge.setAttribute("aria-label", "Merge");
      merge.setAttribute("aria-description", shape.inputs + " alternative paths, one exit");
      return merge;
    }
    case "line": {
      const { edge, destination, label } = shape;
      const node = element("div", "count");
      node.tabIndex = 0;
      node.setAttribute("aria-label", label + " · To " + destination.title);
      node.dataset["edge"] = edge.id;
      node.append(element("span", "guard", label));
      if (Option.isNone(maybeRuntime) || shape.terminal) {
        return annotate(node, node, `line:${edge.id}`, label);
      }
      const runtime = maybeRuntime.value;
      if (mode === "now") {
        const maybeData = Option.orElse(measuredAt(runtime.edges, edge.id), () => (shape.unique ? measuredAt(runtime.steps, edge.to) : Option.none()));
        node.append(details.count({ label: workflow.title + " › " + destination.title, maybeData, status: "queued", asOf: runtime.asOf }));
      } else {
        const place = { kind: "edge", id: edge.id } as const;
        const count = historicalCount({ runtime, hours, place });
        node.append(element("span", "queue-count", count));
        const maybeStats = Option.flatMap(findFinishedWindow({ runtime, hours, place }), (window) => Option.fromNullishOr(window.wait));
        const wait = timing({ maybeStats, stat });
        if (metric === "time") node.append(element("span", "wait", wait));
        node.setAttribute("aria-description", "Finished tasks through this queue: " + count + (metric === "time" ? ". Wait " + wait : ""));
      }
      return annotate(node, node, `line:${edge.id}`, label);
    }
    case "end": {
      const node = element("div", "terminal");
      node.append(element("div", "end"), element("strong", "", shape.end.title));
      if (Option.isSome(maybeRuntime) && mode === "finished") {
        const count = historicalCount({ runtime: maybeRuntime.value, hours, place: { kind: "end", id: shape.end.id } });
        node.append(element("span", "count", count));
        node.setAttribute("aria-description", "Tasks that finished here: " + count);
      }
      return annotate(node, node, `end:${idOf(shape.end)}`, shape.end.title);
    }
    case "finished": {
      if (Option.isNone(maybeRuntime) || mode === "now") return element("div", "line-handle");
      const count = historicalCount({ runtime: maybeRuntime.value, hours, place: { kind: "finished" } });
      const node = element("div", "count movement final", count);
      node.setAttribute("aria-description", "Tasks that finished here: " + count);
      return node;
    }
    case "stop": {
      const stop = element("div", "end");
      stop.setAttribute("role", "img");
      stop.setAttribute("aria-label", "End");
      return stop;
    }
  }
}
