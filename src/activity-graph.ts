import { activityInputTitle, type ActivityInput, type ActivityModel, type ActivityModelGroup, type ActivityStep, type ActivityWorkflow } from "./activity"
import { declaredModelGroups, displayModel } from "./activity-models"
import { generativeResourceNames, type GraphEvent, type GraphStep, type WorkflowGraph } from "./graph"

export { activityModelGroups, firstAvailableModel, type ActivityModelBinding } from "./activity-models"

const words = (id: string) => id.replace(/[-_]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2")

const inputOf = (event: GraphEvent, id: string): ActivityInput => {
  switch (event.kind) {
    case "timer": {
      const [scale, unit] = ([[86_400_000, "day"], [3_600_000, "hour"], [60_000, "minute"], [1_000, "second"]] as const)
        .find(([ms]) => event.everyMs % ms === 0) ?? [1, "millisecond"]
      const n = event.everyMs / scale
      return { name: "timer", id, schedule: `Every ${n} ${unit}${n === 1 ? "" : "s"}` }
    }
    case "list":
      return { name: "event", id, resource: "workflow.list", eventTypes: [`Added item keyed by ${event.key}`] }
    case "change":
      return { name: "event", id, resource: "workflow.task", eventTypes: [`${event.field} changed`] }
    case "request":
    case "task":
      return event.source === undefined ? { name: "enqueue", id }
        : { name: "event", id, resource: event.source.resource, eventTypes: event.source.eventTypes }
  }
}

const stepOf = ({ graph, step, models, groups }: {
  readonly graph: WorkflowGraph
  readonly step: GraphStep
  readonly models: Readonly<Record<string, ActivityModel>>
  readonly groups: Readonly<Record<string, ActivityModelGroup>>
}): ActivityStep => {
  const details = {
    id: step.id,
    title: step.activity?.title ?? words(step.id),
    description: step.activity?.description ?? "",
    ...(step.activity?.effects === undefined ? {} : { effects: step.activity.effects }),
    ...(step.activity?.question === undefined ? {} : { question: step.activity.question }),
  }
  if (step.kind === "workflow" && step.workflow) return { ...details, kind: "subworkflow", workflow: step.workflow.name }
  const modelGroup = step.modelGroup
  const group = modelGroup !== undefined && Object.hasOwn(groups, modelGroup) ? groups[modelGroup] : undefined
  if (step.activity?.kind === "decision") {
    if (modelGroup !== undefined && group?.kind === "decision") return {
      ...details, kind: "decision", modelGroup,
      models: group.choices.map(model => ({ ...model, kind: "classification" as const })),
    }
    const bound = (step.access?.resources ?? []).flatMap((id) => {
      const model = Object.hasOwn(models, id) ? models[id] : undefined
      if (!model || graph.resources?.[id]?.type !== "classifier") return []
      return [{ ...displayModel(model.name, model), kind: "classification" as const }]
    })
    const classifiers = bound.length ? bound : (step.activity.classifiers ?? []).map(({ name, icon, kind }) => ({ name, icon, kind }))
    return { ...details, kind: "decision", models: classifiers }
  }
  if (step.activity?.kind === "human") return { ...details, kind: "human" }
  if (step.kind !== "agent") return { ...details, kind: "code" }
  if (modelGroup !== undefined && group?.kind === "agent") {
    return { ...details, kind: "agent", modelGroup, models: group.choices }
  }
  const priority = generativeResourceNames(graph, step).flatMap((id) => {
    const model = Object.hasOwn(models, id) ? models[id] : undefined
    return model === undefined ? [] : [displayModel(model.name, model)]
  })
  return { ...details, kind: "agent", models: priority }
}

/** Keep executable step and line IDs. Older graphs allow an event, end and step to share a name. */
export const activityOfGraph = (graph: WorkflowGraph, models: Readonly<Record<string, ActivityModel>> = {}): ActivityWorkflow => {
  const groups = declaredModelGroups({ graph, models })
  const ids = new Set(graph.steps.map((step) => step.id))
  const unique = (name: string, prefix: string) => {
    let id = name
    while (ids.has(id)) id = prefix + id
    ids.add(id)
    return id
  }
  const inputs = new Map<string, ActivityInput>(graph.events.map(event => {
    const id = unique(event.id, "event:")
    return [event.id, { ...inputOf(event, id), ...(id === event.id ? {} : { originalId: event.id }) }] as const
  }))
  const ends = new Map(graph.endStates.map((end) => [end, unique(end, "end:")]))
  return {
    id: graph.name,
    title: graph.title ?? words(graph.name),
    inputs: [...inputs.values()],
    ...(graph.modelGroups === undefined ? {} : { modelGroups: groups }),
    steps: graph.steps.map(step => stepOf({ graph, step, models, groups })),
    ends: graph.endStates.map((end) => ({ id: ends.get(end)!, title: words(end), ...(ends.get(end) === end ? {} : { originalId: end }) })),
    edges: graph.lines.map(({ id, from, to, guard }) => ({
      id,
      from: "event" in from ? inputs.get(from.event)!.id : "step" in from ? from.step : ends.get(from.end)!,
      to: "step" in to ? to.step : ends.get(to.end)!,
      guard: guard ?? ("event" in from ? activityInputTitle(inputs.get(from.event)!)
        : "step" in from ? words(from.endState) : words(from.end)),
    })),
  }
}
