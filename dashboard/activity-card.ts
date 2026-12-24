import type { ActivityEffect, ActivityInput, ActivityModel, ActivityWindow } from "../src/activity"
import type { ActivityData, ActivitySelection } from "./activity"
import type { ActivityShape } from "./activity-graph"
import type { activityDetails } from "./activity-details"
import { finishedWindow, historicalCount } from "./activity-history"
import { element, kinds, mergeIcon, type Detail } from "./activity-legend"
import { timing, usageLine, type Filters } from "./activity-readings"
import { differenceMark } from "./compare"
import type { SymbolName } from "./activity-icons"

const inputDetail = (input: ActivityInput): Detail => {
  switch (input.name) {
    case "event": return { title: input.resource, description: input.eventTypes.join(" · ") }
    case "timer": return { title: "Timer", description: input.schedule }
    case "enqueue": return { title: "Direct enqueueing enabled", description: "A caller can add a task directly." }
  }
}

export const effectDetail = (effect: ActivityEffect) => {
  if (effect.op === "enqueue") return {
    symbol: "send" as const, label: "Enqueue", target: effect.target,
    description: "Add a task to another workflow and continue without waiting.",
  }
  return { symbol: effect.op, label: effect.name, target: effect.resource, description: effect.op === "action" ? "Resource action" : "Resource event" }
}

export const modelDetail = (model: ActivityModel, index: number): { symbol: SymbolName; provider: string; detail: Detail } => {
  const known = { openai: "OpenAI", anthropic: "Anthropic", typesafe: "TypeSafe" }
  const symbol = model.icon === "openai" || model.icon === "anthropic" || model.icon === "typesafe" ? model.icon : "model"
  const provider = symbol === "model" ? model.icon : known[symbol]
  const role = "kind" in model && model.kind === "classification" ? "Decision model" : index === 0 ? "First choice" : "Fallback " + index
  return { symbol, provider, detail: { title: model.name, description: provider + " · " + role } }
}

export function reading(filters: Filters, window: ActivityWindow | undefined, configured: readonly ActivityModel[] = []) {
  const { metric, stat } = filters
  if (metric !== "usage") {
    const stats = window?.[metric]
    return element("span", stats ? "measurement" : "measurement missing", timing({ stats, stat }))
  }
  const usage = element("div", "usage")
  if (!window?.usage?.length) {
    if (configured.length && !window?.usage) {
      for (const [index, model] of configured.entries()) {
        const { provider } = modelDetail(model, index)
        usage.append(element("span", "usage-row missing", "Configured · " + provider + " · " + model.name + " · Not measured"))
      }
    } else usage.append(element("span", "missing", window?.usage ? "No usage" : "Usage not measured"))
    return usage
  }
  for (const row of window.usage) {
    const { model, account, amount } = usageLine({ row, stat })
    const item = element("div", "usage-row")
    const label = element("div", "", model)
    if (account) label.append(element("span", "account", account))
    item.append(label, element("span", "measurement", amount))
    usage.append(item)
  }
  return usage
}

interface MetricPlacement {
  card: Pick<HTMLElement, "clientWidth" | "clientHeight">
  metric: Pick<HTMLElement, "offsetLeft" | "offsetTop" | "offsetHeight">
  annotated: boolean
}

/** The arrow leaves from the bottom centre. Only move it down if the pill crosses
 * that point or if comments or comparison marks need space below the pill. */
export function metricClearance({ card, metric, annotated }: MetricPlacement) {
  if (!annotated && metric.offsetLeft > card.clientWidth / 2) return 0
  return Math.max(0, metric.offsetTop + metric.offsetHeight - card.clientHeight)
}

interface Scene {
  data: ActivityData
  filters: Filters
  details: ReturnType<typeof activityDetails>
  selected: string
  select: (selection: ActivitySelection) => void
}

export function activityCard(shape: ActivityShape, scene: Scene): HTMLElement {
  const { data, filters, details } = scene
  const { workflow, runtime } = data
  const { hours, stat, metric, mode } = filters
  const asOf = runtime?.asOf ?? 0
  const annotate = (node: HTMLElement, target: HTMLElement, key: ActivitySelection["key"], label: string) => {
    const selection = { workflow: workflow.id, key, label }
    node.dataset["key"] = key
    const count = data.commentCounts?.get(key) ?? 0
    const difference = data.compare?.differences.get(key)
    const mark = data.compare && difference ? differenceMark({ difference, side: data.compare.side }) : undefined
    const custom = data.differences?.get(key)
    const annotation = element("div", "annotation")
    if (mark || custom) {
      node.classList.add(mark?.marker ?? "jive-" + (custom === "new" ? "added" : custom))
      annotation.append(element("span", "mark", mark?.tag ?? custom?.toUpperCase()))
    }
    if (data.onComment && (count || key.startsWith("step:"))) {
      const comments = element("button", "comment", count ? String(count) : "+")
      comments.setAttribute("aria-label", label + " · " + count + " comments")
      comments.onclick = () => data.onComment?.(selection)
      annotation.append(comments)
    }
    const wrapper = element("div", "placed")
    wrapper.append(node)
    if (annotation.childElementCount) wrapper.append(annotation)
    if (data.onSelect || data.onComment || target.classList.contains("copy")) {
      if (!(target instanceof HTMLButtonElement)) {
        target.tabIndex = 0
        target.setAttribute("role", "button")
        target.onkeydown = event => {
          if (event.target === target && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault()
            target.click()
          }
        }
      }
      target.setAttribute("aria-label", label)
      target.classList.add("inspect")
      target.onclick = event => {
        if (event.target instanceof Element && event.target.closest("button") && !(target instanceof HTMLButtonElement)) return
        scene.select(selection)
      }
    }
    return wrapper
  }

  switch (shape.kind) {
    case "start": {
      const area = element("div", "start-area")
      const dot = element("div", "start")
      dot.setAttribute("role", "img")
      dot.setAttribute("aria-label", "Start")
      const triggers = element("div", "triggers")
      const input = inputDetail(shape.input)
      triggers.append(details.badge(shape.input.name, "trigger", input))
      area.append(triggers, dot)
      return annotate(area, dot, `event:${shape.input.originalId ?? shape.input.id}`, input.title)
    }
    case "step": {
      const { step } = shape
      const node = element("div", shape.branch ? "activity branch" : "activity")
      node.dataset["step"] = step.id
      const badges = element("div", "badges")
      badges.append(details.badge(step.kind, "kind", step.workflow
        ? { title: "Run " + step.workflow, description: "Wait for this workflow to finish before continuing." }
        : kinds[step.kind]))
      for (const [index, model] of (step.models ?? []).entries()) {
        const { symbol, detail } = modelDetail(model, index)
        badges.append(details.badge(symbol, "model", detail))
      }
      node.append(badges)
      const copy = element("button", "copy")
      if (runtime) {
        if (mode === "now") {
          node.append(details.count({
            label: workflow.title + " › " + step.title, data: runtime.steps[step.id], asOf, status: "running",
          }, "step-count running"))
        } else {
          const count = historicalCount({ runtime, hours, place: { kind: "step", id: step.id } })
          node.append(element("span", "step-count", count))
          copy.setAttribute("aria-description", "Finished tasks through this step: " + count)
        }
      }
      copy.setAttribute("aria-pressed", String(scene.selected === "step:" + (step.originalId ?? step.id)))
      copy.append(element("strong", "name", step.title), element("span", "description", step.description))
      const effects = element("div", "effects")
      for (const effect of step.effects ?? []) {
        const { symbol, label, target, description } = effectDetail(effect)
        const button = details.badge(symbol, "effect", { title: label + " · " + target, description })
        button.dataset["operation"] = effect.op
        button.append(element("span", "verb", label), element("span", "target", target))
        effects.append(button)
      }
      node.append(copy, effects)
      if (runtime && mode === "finished") {
        const window = finishedWindow({ runtime, hours, place: { kind: "step", id: step.id } })
        const pill = reading(filters, window, step.models)
        pill.classList.add("step-metric")
        node.append(pill)
      }
      return annotate(node, copy, `step:${step.originalId ?? step.id}`, step.title)
    }
    case "decision": {
      const { step } = shape
      const node = element("div", "diamond")
      const question = step.question ?? step.title + "?"
      node.append(element("span", "question", question))
      return annotate(node, node, `decision:${step.originalId ?? step.id}`, question)
    }
    case "merge": {
      const merge = mergeIcon(shape.inputs)
      merge.classList.add("merge")
      merge.setAttribute("role", "img")
      merge.setAttribute("aria-label", "Merge")
      merge.setAttribute("aria-description", shape.inputs + " alternative paths, one exit")
      return merge
    }
    case "line": {
      const { edge, destination } = shape
      const node = element("div", "count")
      node.tabIndex = 0
      node.setAttribute("aria-label", (edge.guard ? edge.guard + " · " : "") + "To " + destination.title)
      node.dataset["edge"] = edge.id
      if (edge.guard) node.append(element("span", "guard", edge.guard))
      if (!runtime || shape.terminal) {
        if (!edge.guard) node.className = "line-handle"
        return annotate(node, node, `line:${edge.id}`, edge.guard ?? "To " + destination.title)
      }
      if (mode === "now") {
        const line = runtime.edges[edge.id] ?? (shape.unique ? runtime.steps[edge.to] : undefined)
        node.append(details.count({ label: workflow.title + " › " + destination.title, data: line, status: "queued", asOf }))
      } else {
        const place = { kind: "edge", id: edge.id } as const
        const count = historicalCount({ runtime, hours, place })
        node.append(element("span", "", count))
        const wait = metric === "time" ? timing({ stats: finishedWindow({ runtime, hours, place })?.wait, stat }) : undefined
        if (wait) node.append(element("span", "wait", wait))
        node.setAttribute("aria-description", "Finished tasks through this queue: " + count + (wait ? ". Wait " + wait : ""))
      }
      return annotate(node, node, `line:${edge.id}`, edge.guard ?? "To " + destination.title)
    }
    case "end": {
      const node = element("div", "terminal")
      node.append(element("div", "end"), element("strong", "", shape.end.title))
      if (runtime && mode === "finished") {
        const count = historicalCount({ runtime, hours, place: { kind: "end", id: shape.end.id } })
        node.append(element("span", "count", count))
        node.setAttribute("aria-description", "Tasks that finished here: " + count)
      }
      return annotate(node, node, `end:${shape.end.originalId ?? shape.end.id}`, shape.end.title)
    }
    case "finished": {
      if (!runtime || mode === "now") return element("div", "line-handle")
      const count = historicalCount({ runtime, hours, place: { kind: "finished" } })
      const node = element("div", "count movement final", count)
      node.setAttribute("aria-description", "Tasks that finished here: " + count)
      return node
    }
    case "stop": {
      const stop = element("div", "end")
      stop.setAttribute("role", "img")
      stop.setAttribute("aria-label", "End")
      return stop
    }
  }
}
