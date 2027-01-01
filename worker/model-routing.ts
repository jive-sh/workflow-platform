import { type Effect, Option, Record, Struct } from "effect";
import { displayLabel, validReset } from "../src/activity-models";
import { generativeResourceNames, type BoundResource, type GraphStep, type WorkflowGraph } from "../src/graph";
import { allows, declaredResource, isDecision, modelGroupOf, resourcesOf } from "../src/graph-reads";
import type { ModelChoice } from "../src/model-groups";
import { acceptsModel } from "../src/model-selection";
import { optionalField } from "../src/optional-field";
import type { TakenStep, TakeInput, WorkerModelOffer } from "./platform-client";
import { boundResource } from "./run-resources";
import type { WorkerOptions } from "./worker";

type OfferOfWorkflow = WorkerModelOffer & { readonly workflow: string };

const choosesModel = (step: GraphStep): boolean => Option.isSome(Option.fromUndefinedOr(step.modelGroup));

/** The models a step may be told to use: its own group's, and for an agent the classifiers its access names. */
const choicesOf = (graph: WorkflowGraph, step: GraphStep): ReadonlyArray<ModelChoice> => {
  if (!choosesModel(step)) return [];
  const own = Option.match(modelGroupOf(graph, step), { onNone: () => [], onSome: ({ choices }) => choices });
  if (step.kind !== "agent") return own;
  const groups = Option.getOrElse(Option.fromUndefinedOr(graph.modelGroups), () => ({}));
  const classifiers = Record.values(groups).flatMap((group) =>
    group.kind === "decision" ? group.choices.filter((choice) => resourcesOf(step).includes(choice.resource)) : [],
  );
  return [...own, ...classifiers];
};

/** An offer as it is sent: only what a person may see of it. */
const sentOffer = (workflow: string, offer: WorkerModelOffer): OfferOfWorkflow => ({
  workflow,
  resource: offer.resource,
  model: offer.model,
  connector: offer.connector,
  available: offer.available,
  // An offer that says its readings aren't known says so as it was given.
  ...Struct.pick(offer, ["windows"]),
  ...optionalField(
    "windows",
    Option.map(Option.fromNullishOr(offer.windows), (windows) =>
      windows
        .filter(({ window }) => displayLabel(window))
        .map((reading) => ({
          ...Struct.pick(reading, ["window", "remainingPercent"]),
          ...optionalField("resetsAt", validReset(Option.fromUndefinedOr(reading.resetsAt))),
        })),
    ),
  ),
  ...optionalField("plan", Option.filter(Option.fromUndefinedOr(offer.plan), displayLabel)),
});

/** Only transport declared choices, even when a machine serves several workflows or has other accounts configured. */
export function* modelCapabilities(input: {
  readonly options: WorkerOptions;
  readonly steps: TakeInput["steps"];
}): Effect.fn.Return<Pick<TakeInput, "modelGroups" | "modelPriority" | "modelOffers">, unknown> {
  const served = input.options.workflows.map((workflow) => ({
    workflow,
    steps: workflow.graph.steps.filter((step) => input.steps.some((one) => one.workflow === workflow.name && one.step === step.id)),
  }));
  const isLegacy = served.some(({ workflow, steps }) => steps.some((step) => !choosesModel(step) && generativeResourceNames(workflow.graph, step).length > 0));
  const grouped = served.filter(({ steps }) => steps.some(choosesModel));
  const maybeModelOffers = Option.filter(input.options.maybeModelOffers, () => grouped.length > 0);
  const offers: Array<OfferOfWorkflow> = [];
  if (Option.isSome(maybeModelOffers)) {
    for (const { workflow, steps } of grouped) {
      const choices = steps.flatMap((step) => choicesOf(workflow.graph, step));
      for (const offer of yield* maybeModelOffers.value(workflow)) {
        const isChoice = choices.some((choice) => choice.resource === offer.resource && choice.model === offer.model);
        if (displayLabel(offer.connector) && isChoice) offers.push(sentOffer(workflow.name, offer));
      }
    }
  }
  return {
    ...(isLegacy ? { modelPriority: true as const } : {}),
    ...(grouped.length > 0 ? { modelGroups: true as const } : {}),
    ...optionalField(
      "modelOffers",
      Option.map(maybeModelOffers, () => offers),
    ),
  };
}

export interface BoundModel {
  readonly resource: string;
  readonly binding: BoundResource;
}

/**
 * Whether this machine offers the chosen model, and for a writer each classifier its step's access names: one bound to
 * this machine it must offer, and one bound to the organization it reaches through the organization's server, which
 * checks each call. Which of the two a classifier is comes from the binding the server gave, as the organization's
 * declaration says, never from what this machine offers. A classifier with no binding refuses the run.
 */
const isServedHere = (input: {
  readonly graph: WorkflowGraph;
  readonly step: GraphStep;
  readonly taken: TakenStep;
  readonly offers: ReadonlyArray<OfferOfWorkflow>;
  readonly bound: BoundModel;
}): boolean => {
  const { graph, step, taken, bound } = input;
  const offers = input.offers.filter((offer) => offer.workflow === taken.workflow && offer.available);
  const isOffered = Option.exists(
    taken.maybeModelChoice,
    (choice) =>
      bound.binding.instance === choice.model &&
      offers.some((offer) => offer.resource === bound.resource && offer.model === choice.model && offer.connector === choice.connector),
  );
  if (!isOffered) return false;
  // A writer can also need a classifier. Its binding is independent of the writer selection.
  if (step.kind !== "agent") return true;
  return resourcesOf(step).every((name) => {
    const maybeClassifier = Option.filter(declaredResource(graph, name), (one) => one.provider === "classifier" && one.type === "classifier");
    if (Option.isNone(maybeClassifier)) return true;
    const classifier = maybeClassifier.value;
    return (
      allows(classifier, { provider: classifier.provider, type: classifier.type, permission: "classify" }) &&
      Option.exists(
        boundResource(taken, name),
        (binding) =>
          binding.provider === classifier.provider &&
          binding.type === classifier.type &&
          (binding.connection !== "worker" || offers.some((offer) => offer.resource === name && offer.model === binding.instance)),
      )
    );
  });
};

/** A grouped claim cannot silently downgrade to a legacy or ambient runner. */
export function selectedModel(input: {
  readonly graph: WorkflowGraph;
  readonly step: GraphStep;
  readonly taken: TakenStep;
  readonly offers: ReadonlyArray<OfferOfWorkflow>;
}): BoundModel | "unselected" | "refused" {
  const { graph, step, taken } = input;
  const maybeChoice = taken.maybeModelChoice;
  const maybeAssigned = taken.maybeModelResource;
  if (!acceptsModel({ graph, step, maybeChoice })) return "refused";
  if (Option.isNone(maybeChoice)) {
    const candidates = generativeResourceNames(graph, step);
    if (Option.isNone(maybeAssigned) && candidates.length === 0) return "unselected";
    if (!Option.exists(maybeAssigned, (name) => candidates.includes(name))) return "refused";
  }
  const maybeResource = Option.filter(selectedResource(taken), (name) => name.length > 0);
  if (Option.isNone(maybeResource) || Option.exists(maybeAssigned, (name) => name !== maybeResource.value)) return "refused";
  const resource = maybeResource.value;
  const maybeDeclaration = declaredResource(graph, resource);
  const maybeBinding = Option.filter(
    boundResource(taken, resource),
    (binding) =>
      binding.connection.trim().length > 0 &&
      binding.instance.trim().length > 0 &&
      binding.instance !== "*" &&
      Option.exists(maybeDeclaration, (declaration) => binding.provider === declaration.provider && binding.type === declaration.type),
  );
  if (Option.isNone(maybeBinding)) return "refused";
  const bound = { resource, binding: maybeBinding.value };
  if (bound.binding.connection === "worker" && !isServedHere({ ...input, bound })) return "refused";
  if (isDecision(step) && Option.exists(maybeChoice, (choice) => bound.binding.instance !== choice.model)) return "refused";
  return bound;
}

/** The resource a take selected: its choice's, or the one it assigned to a step without groups. */
const selectedResource = (taken: TakenStep): Option.Option<string> =>
  Option.orElse(
    Option.map(taken.maybeModelChoice, ({ resource }) => resource),
    () => taken.maybeModelResource,
  );

/** The resources a run may reach: those its step's access names, but of the models only the one selected. */
export const scopedResourceNames = (input: { readonly graph: WorkflowGraph; readonly step: GraphStep; readonly taken: TakenStep }): ReadonlyArray<string> => {
  const { graph, step, taken } = input;
  const choices = Option.match(modelGroupOf(graph, step), { onNone: () => [], onSome: (group) => group.choices });
  return resourcesOf(step).filter(
    (name) =>
      Option.contains(selectedResource(taken), name) ||
      (!choices.some((choice) => choice.resource === name) &&
        !Option.exists(declaredResource(graph, name), (declaration) => declaration.type === "generative-inference")),
  );
};
