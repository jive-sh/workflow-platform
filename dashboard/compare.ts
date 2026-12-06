// How a proposed version of a workflow differs from the current one, element by element, by the keys `elementKeyOf`
// gives them: what a proposal adds, removes and changes, each change in words. The view marks each by shape and label
// as well as colour (`differenceMarks`), so nothing rests on colour alone.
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

const stepChanges = (current: GraphStep, proposed: GraphStep): ReadonlyArray<string> => {
  const changes: Array<string> = []
  if (current.kind !== proposed.kind) changes.push(`It becomes a ${proposed.kind} step instead of a ${current.kind} step.`)
  const addedEnds = proposed.endStates.filter((end) => !current.endStates.includes(end))
  const removedEnds = current.endStates.filter((end) => !proposed.endStates.includes(end))
  if (addedEnds.length > 0) changes.push(`New end states: ${listWords(addedEnds)}.`)
  if (removedEnds.length > 0) changes.push(`End states removed: ${listWords(removedEnds)}.`)
  if (current.workflow?.name !== proposed.workflow?.name)
    changes.push(
      proposed.workflow === undefined
        ? `It no longer runs the ${workflowWords(current.workflow!.name)} workflow.`
        : `It runs the ${workflowWords(proposed.workflow.name)} workflow${current.workflow === undefined ? "" : ` instead of ${workflowWords(current.workflow.name)}`}.`,
    )
  if (JSON.stringify(current.retries ?? null) !== JSON.stringify(proposed.retries ?? null))
    changes.push(
      proposed.retries === undefined
        ? "It no longer retries a failed run."
        : `A failed run is tried up to ${proposed.retries.limit} times, then it ends "${proposed.retries.giveUp}".`,
    )
  const access = (step: GraphStep) => JSON.stringify(step.access ?? null)
  if (access(current) !== access(proposed)) changes.push("What its code may use changes.")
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
      const old = before.get(key)
      if (old === undefined) differences.set(key, { status: "added" })
      else {
        const changes = input.changes(old, item)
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
    changes: (before, after) =>
      JSON.stringify(before.limit ?? null) === JSON.stringify(after.limit ?? null)
        ? []
        : [after.limit === undefined ? "Its limit is removed." : `It may be travelled at most ${after.limit.times} times, then "${after.limit.giveUp}".`],
  })
  return differences
}

/** Which side of a comparison a view draws: the current version marks what the proposal removes, the proposed what it adds. */
export type ComparedSide = "current" | "proposed"

/** The mark a difference gets on one side, if any: its tag's words and the marker class the view adds to the element. */
export const differenceMark = (input: { readonly difference: Difference; readonly side: ComparedSide }): { readonly tag: string; readonly marker: string } | undefined => {
  const { difference, side } = input
  if (difference.status === "changed") return { tag: "CHANGED", marker: "jive-changed" }
  if (difference.status === "added") return side === "proposed" ? { tag: "NEW", marker: "jive-added" } : undefined
  return side === "current" ? { tag: "REMOVED", marker: "jive-removed" } : undefined
}

/** A difference in words for the element's panel. */
export const differenceWords = (difference: Difference): ReadonlyArray<string> =>
  difference.status === "added"
    ? ["New in the proposed version."]
    : difference.status === "removed"
      ? ["Removed in the proposed version."]
      : ["Changed in the proposed version:", ...difference.changes]
