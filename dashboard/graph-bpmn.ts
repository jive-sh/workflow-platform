// A workflow's diagram written from its registered graph alone, in the platform's BPMN contract (DESIGN.md, "The BPMN
// contract"), so any workflow draws: a code-defined one, or one whose package ships no diagram. Each element binds by its
// jive: attribute; names are the graph's ids in words. A step with several end states gets a decision named by the step,
// its lines named by its end states; a step several drawn lines enter gets a merge in front. Change events on one field
// that resume different end states are different circles, as `startEventOf` matches them.
import type { GraphEvent, WorkflowGraph } from "../src/graph"
import { workflowWords } from "./words"

const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")

/** A BPMN id from any text: XML ids allow only letters, digits, `_`, `-` and `.`, and can't start with a digit. */
const idOf = (prefix: string, text: string) => `${prefix}_${text.replace(/[^A-Za-z0-9]+/g, "_")}`

/** Which start circle an event is drawn as: one per kind, and per field and resumed end state for a change. */
const startKey = (event: GraphEvent): string => (event.kind === "change" ? `change:${event.field}:${event.resumes ?? ""}` : event.kind)

const everyWords = (ms: number): string => {
  const units: ReadonlyArray<{ readonly ms: number; readonly one: string }> = [
    { ms: 7 * 86_400_000, one: "week" },
    { ms: 86_400_000, one: "day" },
    { ms: 3_600_000, one: "hour" },
    { ms: 60_000, one: "minute" },
    { ms: 1000, one: "second" },
  ]
  const unit = units.find((each) => ms % each.ms === 0) ?? units[units.length - 1]!
  const count = Math.round(ms / unit.ms)
  return count === 1 ? `every ${unit.one}` : `every ${count} ${unit.one}s`
}

/** What starts a flow at an event, in words. */
const startWords = (event: GraphEvent): string => {
  switch (event.kind) {
    case "task":
      return "a task arrives"
    case "change":
      return `${workflowWords(event.field).toLowerCase()} changes`
    case "timer":
      return everyWords(event.everyMs)
    case "request":
      return "a request"
    case "list":
      return "an item is listed"
  }
}

const eventDefinition = (event: GraphEvent): string =>
  event.kind === "task" || event.kind === "list"
    ? "<bpmn:messageEventDefinition />"
    : event.kind === "change"
      ? "<bpmn:conditionalEventDefinition />"
      : event.kind === "timer"
        ? "<bpmn:timerEventDefinition />"
        : "<bpmn:signalEventDefinition />"

const eventAttributes = (event: GraphEvent): string =>
  event.kind === "change"
    ? ` jive:field="${escape(event.field)}"${event.resumes === undefined ? "" : ` jive:resumes="${escape(event.resumes)}"`}`
    : event.kind === "list"
      ? ` jive:key="${escape(event.key)}" jive:leftAs="${escape(event.leftAs)}"`
      : ""

/** `graph` as a BPMN document the dashboard lays out and draws, with no positions: the view lays it out when it opens. */
export const bpmnOfGraph = (graph: WorkflowGraph): string => {
  const flows: Array<{ readonly id: string; readonly from: string; readonly to: string; readonly name?: string }> = []
  const flow = (from: string, to: string, name?: string) => {
    if (flows.some((one) => one.from === from && one.to === to && one.name === name)) return
    flows.push({ id: `flow_${flows.length + 1}`, from, to, ...(name === undefined ? {} : { name }) })
  }
  const startOf = (eventId: string) => {
    const event = graph.events.find((each) => each.id === eventId)
    return event === undefined ? idOf("start", eventId) : idOf("start", startKey(event))
  }
  const decides = (step: string) => (graph.steps.find((one) => one.id === step)?.endStates.length ?? 0) > 1
  /** Where a line from `from` is drawn from: a start circle, a step's decision (or the step, with one end state), or an end state. */
  const sourceOf = (from: WorkflowGraph["lines"][number]["from"]): { readonly element: string; readonly name?: string } =>
    "event" in from
      ? { element: startOf(from.event) }
      : "step" in from
        ? decides(from.step)
          ? { element: idOf("decision", from.step), name: from.endState }
          : { element: idOf("step", from.step) }
        : { element: idOf("end", from.end) }
  const targetOf = (to: WorkflowGraph["lines"][number]["to"]) => ("step" in to ? idOf("step", to.step) : idOf("end", to.end))

  // The drawn sources entering each step, to know where a merge goes.
  const entering = new Map<string, Array<{ readonly element: string; readonly name?: string }>>()
  for (const line of graph.lines) {
    if (!("step" in line.to)) continue
    const source = sourceOf(line.from)
    const list = entering.get(line.to.step) ?? []
    if (!list.some((one) => one.element === source.element && one.name === source.name)) list.push(source)
    entering.set(line.to.step, list)
  }
  const merged = (step: string) => (entering.get(step)?.length ?? 0) > 1
  for (const line of graph.lines) {
    const source = sourceOf(line.from)
    flow(source.element, "step" in line.to && merged(line.to.step) ? idOf("merge", line.to.step) : targetOf(line.to), source.name)
  }
  for (const step of graph.steps) {
    if (merged(step.id)) flow(idOf("merge", step.id), idOf("step", step.id))
    if (decides(step.id)) flow(idOf("step", step.id), idOf("decision", step.id))
  }

  const io = (element: string) =>
    flows.filter((one) => one.to === element).map((one) => `<bpmn:incoming>${one.id}</bpmn:incoming>`).join("") +
    flows.filter((one) => one.from === element).map((one) => `<bpmn:outgoing>${one.id}</bpmn:outgoing>`).join("")
  // Elements in workflow order, so the layout's model order puts back edges against the flow.
  const elements: Array<string> = []
  const starts = new Map<string, GraphEvent>()
  for (const event of graph.events) if (!starts.has(startKey(event))) starts.set(startKey(event), event)
  for (const [key, event] of starts) {
    const element = idOf("start", key)
    elements.push(`<bpmn:startEvent id="${element}" name="${escape(startWords(event))}" jive:kind="${event.kind}"${eventAttributes(event)}>${io(element)}${eventDefinition(event)}</bpmn:startEvent>`)
  }
  for (const step of graph.steps) {
    const name = workflowWords(step.id)
    if (merged(step.id)) elements.push(`<bpmn:exclusiveGateway id="${idOf("merge", step.id)}">${io(idOf("merge", step.id))}</bpmn:exclusiveGateway>`)
    const element = idOf("step", step.id)
    const tag = step.kind === "workflow" ? "callActivity" : step.kind === "code" ? "serviceTask" : "task"
    const called = step.workflow === undefined ? "" : ` calledElement="${escape(step.workflow.name)}"`
    const each = step.workflow?.each === undefined ? "" : `<bpmn:multiInstanceLoopCharacteristics />`
    elements.push(`<bpmn:${tag} id="${element}" name="${escape(name)}" jive:kind="${step.kind}" jive:export="${escape(step.id)}"${called}>${io(element)}${each}</bpmn:${tag}>`)
    if (decides(step.id)) elements.push(`<bpmn:exclusiveGateway id="${idOf("decision", step.id)}" name="${escape(`${name}?`)}" jive:ends="${escape(step.id)}">${io(idOf("decision", step.id))}</bpmn:exclusiveGateway>`)
  }
  for (const end of graph.endStates) elements.push(`<bpmn:endEvent id="${idOf("end", end)}" name="${escape(end)}" jive:end="${escape(end)}">${io(idOf("end", end))}</bpmn:endEvent>`)
  for (const one of flows) elements.push(`<bpmn:sequenceFlow id="${one.id}"${one.name === undefined ? "" : ` name="${escape(one.name)}"`} sourceRef="${one.from}" targetRef="${one.to}" />`)
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:jive="https://jive.sh/schema/workflow/1" id="${idOf("definitions", graph.name)}" targetNamespace="https://jive.sh/workflows">`,
    `<bpmn:process id="${idOf("process", graph.name)}" name="${escape(workflowWords(graph.name))}" isExecutable="true" jive:export="${escape(graph.name)}">`,
    ...elements.map((element) => `  ${element}`),
    `</bpmn:process>`,
    `</bpmn:definitions>`,
    ``,
  ].join("\n")
}
