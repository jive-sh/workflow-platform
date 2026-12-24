import type { ActivityEffect, ActivityInput, ActivityModel, ActivityWindow } from "../src/activity"
import type { ActivityData, ActivitySelection } from "./activity"
import type { ActivityShape } from "./activity-graph"
import type { activityDetails } from "./activity-details"
import { finishedWindow, historicalCount } from "./activity-history"
import { element, kinds, mergeIcon, outcomeTip, type Detail } from "./activity-legend"
import { modelProvider, stepModelReadouts } from "./activity-models"
import { timing, usageLine, type Filters } from "./activity-readings"
import { differenceMark } from "./compare"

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

export function reading(filters: Filters, window: ActivityWindow | undefined, configured: readonly ActivityModel[] = []) {
  const { metric, stat } = filters
  if (metric !== "usage") {
    const stats = window?.[metric]
    return element("span", stats?.[stat] == null ? "measurement missing" : "measurement", timing({ stats, stat }))
  }
  const usage = element("div", "usage")
  if (!window?.usage?.length) {
    if (configured.length && !window?.usage) {
      for (const model of configured) {
        const { provider } = modelProvider(model)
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
    item.append(label, element("span", row.stats[stat] == null ? "measurement missing" : "measurement", amount))
    usage.append(item)
  }
  return usage
}

export const taskIntake = 8

/** The layout includes the peak in the wrapper, above the card's own content box. */
export function taskOutline({ width, height }: { width: number; height: number }) {
  const mid = width / 2
  const radius = 13
  return `M${radius} 0 H${mid - taskIntake} L${mid} ${-taskIntake} L${mid + taskIntake} 0 H${width - radius}`
    + ` Q${width} 0 ${width} ${radius} V${height - radius} Q${width} ${height} ${width - radius} ${height}`
    + ` H${radius} Q0 ${height} 0 ${height - radius} V${radius} Q0 0 ${radius} 0 Z`
}

const commentBubble = '<svg aria-hidden="true" width="20" height="20" viewBox="-10 -10 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M-6 -6h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-7l-5 3v-3a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2Z"/></svg>'

export function commentControl({ selection, commentCounts, onComment }: Pick<ActivityData, "commentCounts" | "onComment"> & {
  selection: ActivitySelection
}) {
  const count = commentCounts?.get(selection.key) ?? 0
  if (!onComment || (!count && !selection.key.startsWith("step:"))) return
  return {
    text: count ? String(count) : "",
    label: selection.label + " · " + count + (count === 1 ? " comment" : " comments"),
    open: () => onComment(selection),
  }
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
    const task = key.startsWith("step:")
    const difference = data.compare?.differences.get(key)
    const mark = data.compare && difference ? differenceMark({ difference, side: data.compare.side }) : undefined
    const custom = data.differences?.get(key)
    const annotation = element("div", "annotation")
    if (mark || custom) {
      node.classList.add(mark?.marker ?? "jive-" + (custom === "new" ? "added" : custom))
      const tag = element("span", "mark", mark?.tag ?? custom?.toUpperCase())
      if (task) target.after(tag)
      else annotation.append(tag)
    }
    const control = commentControl({ ...data, selection })
    if (control) {
      const comments = element("button", "comment", control.text)
      comments.setAttribute("aria-label", control.label)
      comments.onclick = control.open
      if (task) {
        comments.insertAdjacentHTML("afterbegin", commentBubble)
        node.append(comments)
      } else annotation.append(comments)
    }
    const wrapper = element("div", "placed")
    if (task) wrapper.style.paddingTop = taskIntake + "px"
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
      for (const { symbol, detail, active } of stepModelReadouts({ step, workflow, runtime })) {
        const badge = details.badge(symbol, "model", detail)
        if (active) badge.dataset["active"] = "true"
        badges.append(badge)
      }
      node.append(badges)
      const copy = element("button", "copy")
      if (runtime) {
        if (mode === "now") {
          node.append(details.count({
            label: workflow.title + " › " + step.title, data: runtime.steps[step.id], asOf, status: "running",
          }, "step-count running"))
        } else {
          const selection = { runtime, hours, place: { kind: "step", id: step.id } } as const
          const count = historicalCount(selection)
          const badge = element("div", "step-count finished")
          const measurement = reading(filters, finishedWindow(selection), step.models)
          measurement.classList.add("step-metric")
          badge.append(element("span", "visits", count), measurement)
          node.append(badge)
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
      const id = step.originalId ?? step.id
      const decisionKey = `decision:${id}` as const
      // Keep existing reviews attached to the original question, inside the task.
      if (shape.outcomes.length > 1 && (step.question || data.commentCounts?.has(decisionKey)
        || data.compare?.differences.has(decisionKey) || data.differences?.has(decisionKey))) {
        const question = step.question || "Outcomes"
        const text = element("div", "question", question)
        node.append(annotate(text, text, decisionKey, question))
      }
      const outcomes = element("div", "outcomes")
      for (const { id, label } of shape.outcomes) {
        const button = element("button", "outcome", label)
        button.dataset["outcome"] = id
        button.setAttribute("aria-label", step.title + " · " + label)
        button.onclick = () => scene.select({ workflow: workflow.id, key: `line:${id}`, label })
        outcomes.append(button)
      }
      // Legacy diagrams can omit their terminal edge entirely.
      if (!shape.outcomes.length) outcomes.append(element("span", "outcome", "Finished"))
      for (const badge of Array.from(outcomes.children)) badge.insertAdjacentHTML("beforeend", outcomeTip)
      node.append(outcomes)
      return annotate(node, copy, `step:${id}`, step.title)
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
      const { edge, destination, label } = shape
      const node = element("div", "count")
      node.tabIndex = 0
      node.setAttribute("aria-label", label + " · To " + destination.title)
      node.dataset["edge"] = edge.id
      node.append(element("span", "guard", label))
      if (!runtime || shape.terminal) {
        return annotate(node, node, `line:${edge.id}`, label)
      }
      if (mode === "now") {
        const line = runtime.edges[edge.id] ?? (shape.unique ? runtime.steps[edge.to] : undefined)
        node.append(details.count({ label: workflow.title + " › " + destination.title, data: line, status: "queued", asOf }))
      } else {
        const place = { kind: "edge", id: edge.id } as const
        const count = historicalCount({ runtime, hours, place })
        node.append(element("span", "queue-count", count))
        const wait = metric === "time" ? timing({ stats: finishedWindow({ runtime, hours, place })?.wait, stat }) : undefined
        if (wait) node.append(element("span", "wait", wait))
        node.setAttribute("aria-description", "Finished tasks through this queue: " + count + (wait ? ". Wait " + wait : ""))
      }
      return annotate(node, node, `line:${edge.id}`, label)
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
