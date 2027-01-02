import { Array as Arr, Option } from "effect";
import type { WorkflowGraph } from "./graph";

/** An id in words, as the diagram shows an end state, or a line out of a step that has no label of its own. Pure. */
export const idWords = (id: string) => id.replace(/[-_]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");

/**
 * What the diagram calls a step's end state: the label on the line that leaves it, or that end state in words where the
 * line has none, as `activityOfGraph` names the line. An end state no line leaves isn't drawn, so it keeps its id. Pure.
 */
export const outcomeLabel = ({ graph, step, endState }: { graph: Pick<WorkflowGraph, "lines">; step: string; endState: string }): string =>
  Option.match(
    Arr.findFirst(graph.lines, ({ from }) => "step" in from && from.step === step && from.endState === endState),
    {
      onNone: () => endState,
      onSome: (line) => Option.getOrElse(Option.fromUndefinedOr(line.guard), () => idWords(endState)),
    },
  );
