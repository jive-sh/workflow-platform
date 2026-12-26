import { Array as Arr, Option, Record } from "effect";
import type { ActivityModel, ActivityModelGroup, ActivityRuntime, ActivityStep, ActivityWorkflow } from "../src/activity";
import type { SymbolName } from "./activity-icons";
import type { Detail } from "./activity-legend";
import { connectorOf, findUsageNote, planOf, windowsOf, windowUsage } from "./activity-usage-table";

interface ModelData {
  workflow: Pick<ActivityWorkflow, "modelGroups">;
  maybeRuntime: Option.Option<Pick<ActivityRuntime, "modelGroups">>;
}

/** Which of a group's choices new tasks go to: a choice by its place, none that is eligible, or not known. */
export type ActiveChoice = { readonly _tag: "Choice"; readonly index: number } | { readonly _tag: "NoneEligible" } | { readonly _tag: "Unknown" };
const UNKNOWN: ActiveChoice = { _tag: "Unknown" };

interface ModelGroup {
  readonly kind: ActivityModelGroup["kind"];
  readonly title: string;
  readonly choices: readonly ActivityModel[];
  readonly active: ActiveChoice;
}

/** Runtime choices address declaration slots, including repeated names on different accounts. */
export function findModelGroup({ id, workflow, maybeRuntime }: ModelData & { id: string }): Option.Option<ModelGroup> {
  return Option.map(Option.flatMap(Option.fromUndefinedOr(workflow.modelGroups), Record.get(id)), (group) => {
    const { kind, choices } = group;
    const title = Option.getOrElse(Option.fromUndefinedOr(group.title), () => id);
    const maybeReadings = Option.flatMap(maybeRuntime, (runtime) => Option.fromUndefinedOr(runtime.modelGroups));
    const isSame = (model: ActivityModel, live: ActivityModel) =>
      model.name === live.name &&
      Option.getOrElse(
        Option.map(Option.all([connectorOf(model), connectorOf(live)]), ([declared, reported]) => declared === reported),
        () => true,
      );
    const maybeCurrent = Option.filter(
      Option.flatMap(maybeReadings, Record.get(id)),
      (current) => current.choices.length === choices.length && Arr.zip(choices, current.choices).every(([model, live]) => isSame(model, live)),
    );
    if (Option.isNone(maybeCurrent)) return { kind, title, choices, active: UNKNOWN };
    const active = Option.match(Option.fromNullOr(maybeCurrent.value.active), {
      onNone: (): ActiveChoice => ({ _tag: "NoneEligible" }),
      onSome: (index): ActiveChoice => (Number.isInteger(index) && index >= 0 && index < choices.length ? { _tag: "Choice", index } : UNKNOWN),
    });
    return { kind, title, choices: maybeCurrent.value.choices, active };
  });
}

const usageText = (model: ActivityModel, now: number) =>
  Option.getOrElse(findUsageNote(model), () =>
    Option.getOrElse(windowsOf(model), () => [])
      .map((reading) => {
        const { window, used, resets } = windowUsage(reading, now);
        return (
          window +
          " · " +
          (used === "Unknown" ? "Use unknown" : used + " used") +
          " · " +
          (resets === "Unknown" ? "Reset time unknown" : resets === "Passed" ? "Reset time passed" : "Resets in " + resets)
        );
      })
      .join("\n"),
  );

export const allowanceText = (model: ActivityModel) =>
  Option.match(windowsOf(model), {
    onNone: () => "Subscription unavailable",
    onSome: (windows) =>
      windows.length === 0
        ? "Subscription windows unsupported"
        : windows
            .map(
              (reading) =>
                reading.window +
                " · " +
                Option.match(Option.fromNullOr(reading.remainingPercent), { onNone: () => "Unavailable", onSome: (percent) => percent + "% remaining" }),
            )
            .join("\n"),
  });

const providers = [
  { family: "gpt", symbol: "openai", provider: "OpenAI" },
  { family: "claude", symbol: "anthropic", provider: "Anthropic" },
  { family: "jev", symbol: "typesafe", provider: "TypeSafe" },
] as const;

export function modelProvider({ icon, name }: ActivityModel): { symbol: SymbolName; provider: string } {
  const maybeName = Option.filter(Option.some(name), (one) => /^[a-z]+(?:-[a-z0-9]+(?:[.-][a-z0-9]+)*)?$/i.test(one));
  const maybeFamily = Option.map(maybeName, (one) => one.replace(/-.*$/, "").toLowerCase());
  return Option.match(
    Arr.findFirst(providers, (entry) => (icon ? entry.symbol === icon : Option.contains(maybeFamily, entry.family))),
    {
      onNone: () => ({ symbol: "model", provider: icon }),
      onSome: ({ symbol, provider }) => ({ symbol, provider }),
    },
  );
}

export interface ModelReadout {
  group: string;
  model: ActivityModel;
  symbol: SymbolName;
  active: boolean;
  detail: Detail;
}

interface ModelPreferences {
  group: string;
  choices: readonly ActivityModel[];
  active: ActiveChoice;
  now: number;
}

export function modelReadouts({ group, choices, active, now }: ModelPreferences): ModelReadout[] {
  return choices.map((model, index) => {
    const isActive = active._tag === "Choice" && active.index === index;
    const status =
      active._tag === "Unknown"
        ? "Active choice unknown"
        : active._tag === "NoneEligible"
          ? "No eligible model for new tasks"
          : isActive
            ? "Active for new tasks"
            : "Not selected for new tasks";
    const maybeConnector = connectorOf(model);
    const description = [
      Option.getOrElse(maybeConnector, () => "Connector unavailable"),
      group + " · " + (index + 1) + " of " + choices.length,
      status,
      ...Option.toArray(
        Option.filter(
          Option.flatMap(maybeConnector, () => planOf(model)),
          (plan) => plan.length > 0,
        ),
      ),
      usageText(model, now),
    ].join("\n");
    return { group, model, symbol: modelProvider(model).symbol, active: isActive, detail: { title: model.name, description } };
  });
}

/** The models a step's own record names, as older snapshots have them. */
export const modelsOf = (step: ActivityStep): readonly ActivityModel[] => Option.getOrElse(Option.fromUndefinedOr(step.models), () => []);

export function stepModelReadouts({ step, workflow, maybeRuntime, now }: ModelData & { step: ActivityStep; now: number }): ModelReadout[] {
  if (step.kind !== "agent" && step.kind !== "decision") return [];
  const maybeId = Option.fromUndefinedOr(step.modelGroup);
  const maybeNamed = Option.filter(maybeId, (id) => id.length > 0);
  const maybeGroup = Option.flatMap(maybeNamed, (id) => findModelGroup({ id, workflow, maybeRuntime }));
  if (Option.isSome(maybeGroup)) {
    const { kind, title, choices, active } = maybeGroup.value;
    return kind === step.kind ? modelReadouts({ group: title, choices, active, now }) : [];
  }
  const models = modelsOf(step);
  const isOldReport = (model: ActivityModel) => Option.isNone(connectorOf(model)) && Option.isNone(Option.fromUndefinedOr(model.windows));
  // Older snapshots supply only the provider and configured priority, with no live routing.
  if (Option.isNone(maybeNamed) && models.every(isOldReport)) {
    return models.map((model, index) => {
      const { symbol, provider } = modelProvider(model);
      const role = step.kind === "decision" ? "Decision model" : index === 0 ? "First choice" : "Fallback " + index;
      return { group: "Group unavailable", model, symbol, active: false, detail: { title: model.name, description: provider + " · " + role } };
    });
  }
  return modelReadouts({ group: Option.getOrElse(maybeId, () => "Group unavailable"), choices: models, active: UNKNOWN, now });
}
