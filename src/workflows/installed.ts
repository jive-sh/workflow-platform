import type { GenericDataModel, GenericQueryCtx } from "convex/server";
import { ConvexError } from "convex/values";
import { Option, Predicate, Record, Schema } from "effect";
import type { AnyWorkflow } from "../definition/workflow";
import { optionalField } from "../optional-field";
import type { WorkflowComponentApi } from "./component-api";
import { installedByName } from "./install";

const UNREGISTERED = Schema.encodeSync(Schema.Struct({ registered: Schema.OptionFromNullOr(Schema.Never) }))({ registered: Option.none() });

/** A workflow's definition, whatever fields its tasks have and whatever its steps' code needs. */
export type OrganizationWorkflow = AnyWorkflow;

/** One workflow an organization installs: its definition, and the platform's component installed in the app under the workflow's name. */
export interface InstalledWorkflow {
  readonly definition: OrganizationWorkflow;
  readonly component: WorkflowComponentApi;
}

/** The npm package a workflow comes from: none for one defined outside a package build, or built by a platform that didn't record it. */
export const findPackage = (definition: OrganizationWorkflow) => Option.flatten(Option.fromUndefinedOr(definition.package));

/** Convex types an app's `components` loosely. Each entry under a workflow's name is the platform's component, which `installWorkflows` installed. */
const isPlatformComponent = (component: object): component is WorkflowComponentApi => Predicate.isNotNullish(component);

/** The organization's workflows, each with its component, and one of them by its name. */
export const installedWorkflowsOf = (input: {
  readonly workflows: ReadonlyArray<OrganizationWorkflow>;
  readonly components: Readonly<Record<string, object>>;
}) => {
  const list = input.workflows.map((definition): InstalledWorkflow => ({
    definition,
    component: Option.getOrThrowWith(
      Option.filter(Option.fromNullishOr(input.components[definition.name]), isPlatformComponent),
      () =>
        new ConvexError({
          tag: "WorkflowNotInstalled",
          message: `${definition.name} has no component; convex.config.ts installs it with installWorkflows`,
        }),
    ),
  }));
  const byName = installedByName(list);
  const installed = (name: string): InstalledWorkflow =>
    Option.getOrThrowWith(
      Option.fromUndefinedOr(byName.get(name)),
      () => new ConvexError({ tag: "WorkflowNotRegistered", message: `workflow ${name} is not installed in this organization` }),
    );
  return { list, byName, installed };
};

/**
 * Every installed workflow, in install order: whether it has agent steps and code steps (which its agent and CPU budgets
 * limit), and, once registered, its version, its tasks queued on lines and in steps, its tasks at each end state and its
 * budgets with what runs on them now. A task waiting at an end state counts only there, never also on the line out of it.
 * Each workflow's component is asked once (`workflows.overview`), with the installed graph, so it reads no graph while that
 * is the one registered.
 */
export const readInstalledOverview = async (ctx: Pick<GenericQueryCtx<GenericDataModel>, "runQuery">, list: ReadonlyArray<InstalledWorkflow>) => {
  const rows = [];
  for (const {
    definition: { name, graph },
    component,
  } of list) {
    const maybeOverview = Option.fromNullOr(await ctx.runQuery(component.workflows.overview, { workflow: name, installed: graph }));
    const queuedLines = new Set(graph.lines.filter((line) => !("end" in line.from) && !("end" in line.to)).map((line) => line.id));
    rows.push({
      name,
      usesAgents: graph.steps.some((step) => step.kind === "agent"),
      usesCode: graph.steps.some((step) => step.kind === "code"),
      ...UNREGISTERED,
      ...optionalField(
        "registered",
        Option.map(maybeOverview, ({ counts, ...registered }) => ({
          version: registered.version,
          ...Record.getSomes({ package: Option.fromUndefinedOr(registered.package) }),
          queued:
            counts.lines.filter((line) => queuedLines.has(line.line)).reduce((sum, line) => sum + line.tasks, 0) +
            Option.getOrElse(Option.fromUndefinedOr(counts.manual), () => []).reduce((sum, step) => sum + step.tasks, 0),
          inSteps: counts.steps.reduce((sum, step) => sum + step.tasks, 0),
          ends: counts.ends,
          budgets: counts.budgets,
          ...Record.getSomes({ runLimit: Option.fromUndefinedOr(counts.runLimit) }),
        })),
      ),
    });
  }
  return rows;
};
