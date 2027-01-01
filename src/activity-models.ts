import { Array as Arr, Option, Record, Schema } from "effect";
import type {
  ActivityHistory,
  ActivityModel,
  ActivityModelGroup,
  ActivityModelWindow,
  ActivityRuntimeModelGroup,
  ActivitySubscription,
  ActivityWorkflow,
} from "./activity";
import type { WorkflowGraph } from "./graph";
import { declaredResource } from "./graph-reads";
import type { ModelChoice } from "./model-groups";
import { optionalField } from "./optional-field";

type RuntimeChoice = ActivityRuntimeModelGroup["choices"][number];

/**
 * What a model is bound to, after `...MODEL_BINDING_DEFAULTS`. Resolve only authorized bindings. The installation determines
 * eligibility for this exact resource and model.
 */
export interface ActivityModelBinding extends Pick<RuntimeChoice, "reportExpiresAt"> {
  readonly icon: string;
  readonly connector: string;
  readonly available: boolean;
  /** What is left of the subscription's windows: none when it isn't known, and an empty list when the connector reports none. */
  readonly maybeWindows: Option.Option<readonly ActivityModelWindow[]>;
  /** The public plan name, when the provider gives one. */
  readonly maybePlan: Option.Option<string>;
  /** Private. Resources on the same account share their readings. With none, a resource has its own. Never published. */
  readonly maybeAccount: Option.Option<string>;
}
export const MODEL_BINDING_DEFAULTS = { maybeWindows: Option.none(), maybePlan: Option.none(), maybeAccount: Option.none() } as const;

/** Whose model a choice is now; none for one that nothing is bound to. */
export type ResolveModel = (choice: ModelChoice) => Option.Option<ActivityModelBinding>;
type ModelGraph = Pick<WorkflowGraph, "resources" | "modelGroups">;

// The caller supplies display labels. Never substitute a binding key, path or sign-in address.
export const displayLabel = (value: string) => value.trim().length > 0 && !/[\\/@]/.test(value) && !Array.from(value).some((character) => character < " ");

/** A choice of a group, with the connector it is bound to and its place in the group. */
export interface AvailableModel extends ModelChoice {
  readonly connector: string;
  readonly index: number;
}

/**
 * The first choice of a group whose model is free; none when no choice is. Use the same ordered selection at claim time and
 * when reporting the next choice. Never publish the resource key.
 */
export const selectModel = ({
  group,
  resolve,
}: {
  readonly group: { readonly choices: readonly ModelChoice[] };
  readonly resolve: ResolveModel;
}): Option.Option<AvailableModel> => {
  for (const [index, choice] of group.choices.entries()) {
    const maybeAvailable = Option.filter(resolve(choice), (binding) => binding.available && displayLabel(binding.connector));
    if (Option.isSome(maybeAvailable)) return Option.some({ resource: choice.resource, model: choice.model, connector: maybeAvailable.value.connector, index });
  }
  return Option.none();
};

/** A model as it is drawn: its name, and the icon and connector of its binding where they are fit to show. */
export const displayModel = (name: string, maybeBinding: Option.Option<Pick<ActivityModel, "icon" | "connector">>): ActivityModel => ({
  name,
  icon: Option.match(
    Option.filter(maybeBinding, ({ icon }) => displayLabel(icon)),
    { onNone: () => "", onSome: ({ icon }) => icon },
  ),
  ...optionalField(
    "connector",
    Option.filter(
      Option.flatMap(maybeBinding, (binding) => Option.fromUndefinedOr(binding.connector)),
      displayLabel,
    ),
  ),
});

/** The model name and position belong to the declaration, even when no connector is bound. */
export const declaredModelGroups = ({
  graph,
  models,
}: {
  readonly graph: ModelGraph;
  readonly models: Readonly<Record<string, ActivityModel>>;
}): Readonly<Record<string, ActivityModelGroup>> =>
  Record.map(groupsOf(graph), (group) => ({
    kind: group.kind,
    ...optionalField("title", Option.fromUndefinedOr(group.title)),
    choices: group.choices.map(({ resource, model }) =>
      displayModel(
        model,
        Option.flatMap(declaredResource(graph, resource), () => Record.get(models, resource)),
      ),
    ),
  }));

const groupsOf = (graph: ModelGraph) => Option.getOrElse(Option.fromUndefinedOr(graph.modelGroups), () => ({}));

const encodeWindows = Schema.encodeSync(
  Schema.Struct({
    windows: Schema.OptionFromNullOr(
      Schema.Array(
        Schema.Struct({
          window: Schema.String,
          remainingPercent: Schema.OptionFromNullOr(Schema.Number),
          resetsAt: Schema.OptionFromOptionalKey(Schema.Number),
        }),
      ),
    ),
  }),
);

/** The `windows` of a model as they are sent: null when no reading is fit to show, and an empty list for a connector that reports none. */
const displayWindows = (maybeWindows: Option.Option<readonly ActivityModelWindow[]>) => {
  const maybeReadings = Option.map(maybeWindows, (windows) =>
    windows
      .filter(({ window }) => displayLabel(window))
      .map((reading) => ({
        window: reading.window,
        remainingPercent: Option.filter(Option.fromNullOr(reading.remainingPercent), (percent) => percent >= 0 && percent <= 100),
        resetsAt: validReset(Option.fromUndefinedOr(reading.resetsAt)),
      })),
  );
  const reportsNone = Option.exists(maybeWindows, (windows) => windows.length === 0);
  return encodeWindows({ windows: Option.filter(maybeReadings, (readings) => readings.length > 0 || reportsNone) });
};

/** When a window starts over, where the provider says a time that can be one. */
export const validReset = (maybeResetsAt: Option.Option<number>): Option.Option<number> =>
  Option.filter(maybeResetsAt, (resetsAt) => Number.isFinite(resetsAt) && resetsAt > 0);

const displaySubscription = (id: number, maybePlan: Option.Option<string>): ActivitySubscription => ({
  id,
  ...optionalField("plan", Option.filter(maybePlan, displayLabel)),
});

/** Project one authorized report. Reuse the connector reading across groups and models on the same resource. */
export const activityModelGroups = ({
  graph,
  resolve,
}: {
  readonly graph: ModelGraph;
  readonly resolve: ResolveModel;
}): Readonly<Record<string, ActivityRuntimeModelGroup>> => {
  const bindings = new Map<string, Option.Option<ActivityModelBinding>>();
  const subscriptions = new Map<string, Pick<ActivityModel, "subscription" | "windows">>();
  /** Asks once for each choice of a declared resource, however many groups list it. */
  const lookup: ResolveModel = (choice) => {
    if (Option.isNone(declaredResource(graph, choice.resource))) return Option.none();
    const key = JSON.stringify([choice.resource, choice.model]);
    return Option.getOrElse(Option.fromUndefinedOr(bindings.get(key)), () => {
      const maybeBinding = Option.filter(resolve(choice), ({ connector }) => displayLabel(connector));
      bindings.set(key, maybeBinding);
      return maybeBinding;
    });
  };
  /** What is left of a binding's account, read once and shown with every model on it. */
  const subscriptionOf = (choice: ModelChoice, { maybeAccount, maybePlan, maybeWindows }: ActivityModelBinding) => {
    const account = JSON.stringify(Option.match(maybeAccount, { onNone: () => ({ resource: choice.resource }), onSome: (one) => ({ account: one }) }));
    return Option.getOrElse(Option.fromUndefinedOr(subscriptions.get(account)), () => {
      const subscription = { subscription: displaySubscription(subscriptions.size, maybePlan), ...displayWindows(maybeWindows) };
      subscriptions.set(account, subscription);
      return subscription;
    });
  };
  return Record.map(groupsOf(graph), (group) => ({
    ...encodeActive({ active: Option.map(selectModel({ group, resolve: lookup }), ({ index }) => index) }),
    choices: group.choices.map((choice) =>
      Option.match(lookup(choice), {
        onNone: () => ({ ...displayModel(choice.model, Option.none()), ...displayWindows(Option.none()) }),
        onSome: (binding) => ({
          ...displayModel(choice.model, Option.some(binding)),
          ...subscriptionOf(choice, binding),
          ...optionalField("reportExpiresAt", Option.fromUndefinedOr(binding.reportExpiresAt)),
        }),
      }),
    ),
  }));
};

/** Drop stale or unrelated routing reports and copy only the declared display fields. */
export const runtimeModelGroups = ({
  workflow,
  modelGroups,
}: {
  readonly workflow: ActivityWorkflow;
  readonly modelGroups: NonNullable<ActivityHistory["modelGroups"]>;
}): Readonly<Record<string, ActivityRuntimeModelGroup>> => {
  const declared = Option.getOrElse(Option.fromUndefinedOr(workflow.modelGroups), () => ({}));
  return Record.getSomes(
    Record.map(declared, (declaration: ActivityModelGroup, id) => Option.flatMap(Record.get(modelGroups, id), (report) => displayReport(report, declaration))),
  );
};

/** A group's report by its display fields; none when it is of another list of choices, or names an active one it can't. */
const displayReport = (report: ActivityRuntimeModelGroup, declaration: ActivityModelGroup): Option.Option<ActivityRuntimeModelGroup> => {
  const names = (choices: readonly ActivityModel[]) => JSON.stringify(choices.map(({ name }) => name));
  if (names(report.choices) !== names(declaration.choices)) return Option.none();
  const choices = report.choices.map((model): RuntimeChoice => {
    const maybeModel = Option.some(model);
    const shown = displayModel(model.name, maybeModel);
    if (!isBound(shown)) return { ...shown, ...displayWindows(Option.none()) };
    const maybeDeadline = Option.filter(Option.fromUndefinedOr(model.reportExpiresAt), (at) => Number.isSafeInteger(at) && at > 0);
    const maybeSubscription = Option.filter(Option.fromUndefinedOr(model.subscription), ({ id }) => Number.isInteger(id));
    return {
      ...shown,
      ...displayWindows(Option.fromNullishOr(model.windows)),
      ...optionalField("reportExpiresAt", maybeDeadline),
      ...optionalField(
        "subscription",
        Option.map(maybeSubscription, (one) => displaySubscription(one.id, Option.fromUndefinedOr(one.plan))),
      ),
    };
  });
  const maybeActive = Option.fromNullOr(report.active);
  if (Option.exists(maybeActive, (active) => !Number.isInteger(active) || !Option.exists(Arr.get(choices, active), isBound))) return Option.none();
  return Option.some({ ...encodeActive({ active: maybeActive }), choices });
};

/** The preference a group routes to now; null means that no choice is eligible. */
const encodeActive = Schema.encodeSync(Schema.Struct({ active: Schema.OptionFromNullOr(Schema.Number) }));

const isBound = (model: ActivityModel): boolean => Option.isSome(Option.fromUndefinedOr(model.connector));
