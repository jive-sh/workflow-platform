import { Array as Arr, type Option, Predicate } from "effect";
import type { AnyWorkflow } from "../src/definition/workflow";

/** Whether a module's export is a workflow definition, whichever copy of the platform made it. */
const isWorkflowDefinition = (value: unknown): value is AnyWorkflow =>
  Predicate.isObject(value) && "name" in value && "graph" in value && "runnableSteps" in value;

interface NamedWorkflow {
  readonly exports: Readonly<Record<string, unknown>>;
  readonly workflow: string;
}
/** The definition named `workflow` among a module's exports, whatever each export is called. */
export const findWorkflow = (input: NamedWorkflow): Option.Option<AnyWorkflow<never>> =>
  Arr.findFirst(Object.values(input.exports), (value): value is AnyWorkflow<never> => isWorkflowDefinition(value) && value.name === input.workflow);
