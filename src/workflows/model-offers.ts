import { type Infer, v } from "convex/values";
import { Option, Record } from "effect";
import type { WorkflowGraph } from "../graph";
import type { ModelChoice, ModelGroupKind } from "../model-groups";

export type WorkerModelResources = Readonly<Record<string, readonly string[]>>;
export type ModelGroupDeclaration = { readonly kind: ModelGroupKind; readonly choices: readonly ModelChoice[] };

/** A busy worker can refresh its reading only for the run it is still serving. */
export const modelReportOnly = v.object({ workflow: v.string(), run: v.string(), observedAt: v.number() });

export const modelOffer = v.object({
  workflow: v.string(),
  resource: v.string(),
  model: v.string(),
  connector: v.string(),
  available: v.boolean(),
  windows: v.optional(
    v.union(
      v.null(),
      v.array(
        v.object({
          window: v.string(),
          remainingPercent: v.union(v.number(), v.null()),
          resetsAt: v.optional(v.number()),
        }),
      ),
    ),
  ),
  plan: v.optional(v.string()),
});
export const modelReport = v.object({
  workflow: v.string(),
  version: v.string(),
  account: v.string(),
  device: v.string(),
  offers: v.array(modelOffer),
});
export type ModelReport = Infer<typeof modelReport>;

export const workerConnectionOf = ({ account, device }: Pick<ModelReport, "account" | "device">) => JSON.stringify(["worker", account, device]);

/** The model resources a workflow's own workers provide. */
export const deviceResources = (grants: WorkerModelResources, workflow: string): ReadonlyArray<string> =>
  Option.getOrElse(Record.get(grants, workflow), () => []);

/** The groups of models a workflow's agents choose from, by name. */
export const groupsOf = (graph: WorkflowGraph): Readonly<Record<string, ModelGroupDeclaration>> =>
  Option.getOrElse(Option.fromUndefinedOr(graph.modelGroups), () => ({}));

/** Text fit to show a person: no path, sign-in address or control character. */
const isLabel = (label: string): boolean => label.trim().length > 0 && !/[\\/@\p{Cc}]/u.test(label);

/** Match exact pairs. Worker input can narrow the installed declaration, never add an account or a model. */
export const permittedOffers = (graph: WorkflowGraph, grants: ReadonlyArray<string>, offers: ModelReport["offers"]): ModelReport["offers"] => {
  const choices = Object.values(groupsOf(graph)).flatMap((group) => group.choices);
  return offers.filter((offer) => {
    const { workflow, resource, model, connector } = offer;
    const isPair = (one: { readonly resource: string; readonly model: string }) => one.resource === resource && one.model === model;
    return (
      workflow === graph.name &&
      grants.includes(resource) &&
      choices.some(isPair) &&
      offers.filter((one) => one.workflow === workflow && isPair(one)).length === 1 &&
      isLabel(connector) &&
      Option.getOrElse(Option.map(Option.fromUndefinedOr(offer.plan), isLabel), () => true) &&
      Option.getOrElse(Option.fromNullishOr(offer.windows), () => []).every(
        (entry) =>
          isLabel(entry.window) &&
          Option.getOrElse(
            Option.map(Option.fromNullOr(entry.remainingPercent), (percent) => percent >= 0 && percent <= 100),
            () => true,
          ),
      )
    );
  });
};
