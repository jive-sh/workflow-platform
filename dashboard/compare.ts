// Match the same graph elements across versions using the keys reported by activity selections.
import { Equal, Option } from "effect"
import type { GraphStep, WorkflowGraph } from "../src/graph"
import type { ElementKey } from "./element-keys"
import { workflowWords } from "./words"

export type Difference =
  | { readonly status: "added" }
  | { readonly status: "removed" }
  /** `changes` says what changed, one sentence each. */
  | { readonly status: "changed"; readonly changes: ReadonlyArray<string> }

export type Differences = ReadonlyMap<ElementKey, Difference>

const listWords = (items: ReadonlyArray<string>) => items.map((item) => `"${item}"`).join(", ")

/** A setting as text, to tell two apart. A missing one is like no other. */
const textOf = (maybeSetting: Option.Option<unknown>): string => Option.match(maybeSetting, { onNone: () => "none", onSome: (setting) => JSON.stringify(setting) })

const stepChanges = (current: GraphStep, proposed: GraphStep): ReadonlyArray<string> => {
  const changes: Array<string> = []
  if (current.kind !== proposed.kind) changes.push(`It becomes a ${proposed.kind} step instead of a ${current.kind} step.`)
  const addedEnds = proposed.endStates.filter((end) => !current.endStates.includes(end))
  const removedEnds = current.endStates.filter((end) => !proposed.endStates.includes(end))
  if (addedEnds.length > 0) changes.push(`New end states: ${listWords(addedEnds)}.`)
  if (removedEnds.length > 0) changes.push(`End states removed: ${listWords(removedEnds)}.`)
  const workflowOf = (step: GraphStep) => Option.map(Option.fromUndefinedOr(step.workflow), ({ name }) => name)
  const maybeWorkflow = workflowOf(proposed)
  if (!Equal.equals(workflowOf(current), maybeWorkflow)) {
    const before = (words: (name: string) => string) => Option.match(workflowOf(current), { onNone: () => "", onSome: (name) => words(workflowWords(name)) })
    changes.push(Option.match(maybeWorkflow, {
      onNone: () => before((name) => `It no longer runs the ${name} workflow.`),
      onSome: (name) => `It runs the ${workflowWords(name)} workflow${before((old) => ` instead of ${old}`)}.`,
    }))
  }
  const maybeRetries = Option.fromUndefinedOr(proposed.retries)
  if (textOf(Option.fromUndefinedOr(current.retries)) !== textOf(maybeRetries))
    changes.push(Option.match(maybeRetries, {
      onNone: () => "It no longer retries a failed run.",
      onSome: ({ limit, giveUp }) => `A failed run is tried up to ${limit} times, then it ends "${giveUp}".`,
    }))
  if (textOf(Option.fromUndefinedOr(current.access)) !== textOf(Option.fromUndefinedOr(proposed.access))) changes.push("What its code may use changes.")
  return changes
}

/**
 * Every element the two versions don't share as it is: in `proposed` only (added), in `current` only (removed), or in
 * both with something different (changed). A decision follows its step's end states: it is added or removed with the
 * step's having several end states. A line is the same line when it joins the same two places, as its id says.
 */
export const graphDifferences = (input: { readonly current: WorkflowGraph; readonly proposed: WorkflowGraph }): Differences => {
  const { current, proposed } = input
  const differences = new Map<ElementKey, Difference>()
  const compare = <Item>(input: {
    readonly before: ReadonlyArray<Item>
    readonly after: ReadonlyArray<Item>
    readonly keyOf: (item: Item) => ElementKey
    readonly changes: (before: Item, after: Item) => ReadonlyArray<string>
  }) => {
    const before = new Map(input.before.map((item) => [input.keyOf(item), item]))
    const after = new Map(input.after.map((item) => [input.keyOf(item), item]))
    for (const [key, item] of after) {
      const maybeOld = Option.fromUndefinedOr(before.get(key))
      if (Option.isNone(maybeOld)) differences.set(key, { status: "added" })
      else {
        const changes = input.changes(maybeOld.value, item)
        if (changes.length > 0) differences.set(key, { status: "changed", changes })
      }
    }
    for (const key of before.keys()) if (!after.has(key)) differences.set(key, { status: "removed" })
  }
  compare({ before: current.steps, after: proposed.steps, keyOf: (step) => `step:${step.id}`, changes: stepChanges })
  const deciding = (graph: WorkflowGraph) => graph.steps.filter((step) => step.endStates.length > 1)
  compare({ before: deciding(current), after: deciding(proposed), keyOf: (step) => `decision:${step.id}`, changes: () => [] })
  compare({ before: current.endStates, after: proposed.endStates, keyOf: (end) => `end:${end}`, changes: () => [] })
  compare({
    before: current.events,
    after: proposed.events,
    keyOf: (event) => `event:${event.id}`,
    changes: (before, after) => (JSON.stringify(before) === JSON.stringify(after) ? [] : ["What starts it changes."]),
  })
  compare({
    before: current.lines,
    after: proposed.lines,
    keyOf: (line) => `line:${line.id}`,
    changes: (before, after) => {
      const maybeLimit = Option.fromUndefinedOr(after.limit)
      if (textOf(Option.fromUndefinedOr(before.limit)) === textOf(maybeLimit)) return []
      return [Option.match(maybeLimit, { onNone: () => "Its limit is removed.", onSome: ({ times, giveUp }) => `It may be travelled at most ${times} times, then "${giveUp}".` })]
    },
  })
  return differences
}

/** Which side of a comparison a view draws: the current version marks what the proposal removes, the proposed what it adds. */
export type ComparedSide = "current" | "proposed"

/** The mark a difference gets on one side, if any: its tag's words and the marker class the view adds to the element. */
export const differenceMark = (input: { readonly difference: Difference; readonly side: ComparedSide }): { readonly tag: string; readonly marker: string } | undefined =>
  Option.getOrUndefined(findDifferenceMark(input))

export const findDifferenceMark = ({ difference, side }: {
  readonly difference: Difference; readonly side: ComparedSide
}): Option.Option<{ readonly tag: string; readonly marker: string }> => {
  if (difference.status === "changed") return Option.some({ tag: "CHANGED", marker: "jive-changed" })
  if (difference.status === "added") return side === "proposed" ? Option.some({ tag: "NEW", marker: "jive-added" }) : Option.none()
  return side === "current" ? Option.some({ tag: "REMOVED", marker: "jive-removed" }) : Option.none()
}

/** A difference in words for the element's panel. */
export const differenceWords = (difference: Difference): ReadonlyArray<string> =>
  difference.status === "added"
    ? ["New in the proposed version."]
    : difference.status === "removed"
      ? ["Removed in the proposed version."]
      : ["Changed in the proposed version:", ...difference.changes]
