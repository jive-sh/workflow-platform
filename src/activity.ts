import type { Infer } from "convex/values";
import type * as Wire from "./activity-validators";
import type { Immutable } from "./immutable";

/** A resource package owns its event and action names and payload schemas. */
export type ActivityInput = Immutable<Infer<typeof Wire.input>>;

/** Input queue name for a snapshot without a workflow-supplied label. */
export const activityInputTitle = (input: ActivityInput): string => {
  switch (input.name) {
    case "timer":
      return input.schedule;
    case "enqueue":
      return "Manual trigger";
    case "event": {
      const events = input.eventTypes.join(" or ");
      if (input.resource === "workflow.list" || input.resource === "workflow.task") return events;
      return "On " + (events || input.resource).replace(/[._-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
    }
  }
};

export type ActivityEffect = Immutable<Infer<typeof Wire.effect>>;
export type ActivityModelWindow = Immutable<Infer<typeof Wire.modelWindow>>;
/** Choices in one report share an ID only when they use the same subscription. */
export type ActivitySubscription = Immutable<Infer<typeof Wire.subscription>>;
/** Only public display fields cross the organization boundary, in configured priority order. */
export type ActivityModel = Immutable<Infer<typeof Wire.model>>;
export type ActivityModelGroup = Immutable<Infer<typeof Wire.modelGroup>>;
export type ActivityRuntimeModelGroup = Immutable<Infer<typeof Wire.runtimeModelGroup>>;
export type ActivityClassifier = Immutable<Infer<typeof Wire.classifier>>;
export const jev = { icon: "typesafe", name: "Jev", kind: "classification" } as const;
export type ActivityNode = Immutable<Infer<typeof Wire.node>>;
export type ActivityDescription = Immutable<Infer<typeof Wire.description>>;
export type RunnableActivity = Immutable<Infer<typeof Wire.runnableActivity>>;
export type ActivityStep = Immutable<Infer<typeof Wire.step>>;
export type ActivityEdge = Immutable<Infer<typeof Wire.edge>>;
export type ActivityWorkflow = Immutable<Infer<typeof Wire.workflow>>;
/** All instants are Unix milliseconds. Durations and CPU time are in milliseconds. */
export type ActivityTask = Immutable<Infer<typeof Wire.task>>;
export type ActivityHours = 1 | 24 | 168;
export type ActivityStats = Immutable<Infer<typeof Wire.stats>>;
export type ActivityAccount = Immutable<Infer<typeof Wire.account>>;
export type ActivityUsage = Immutable<Infer<typeof Wire.usage>>;
export type ActivityUsageStats = Immutable<Infer<typeof Wire.usageStats>>;
/** A null collection or statistic means unavailable. An empty collection or a measured zero is distinct. */
export type ActivityWindow = Immutable<Infer<typeof Wire.window>>;
export type ActivityMeasurements = Immutable<Infer<typeof Wire.measurements>>;
export type ActivityRuntime = Immutable<Infer<typeof Wire.runtime>>;
/** A place's tasks now, without its windows. */
export type ActivityLive = Immutable<Infer<typeof Wire.live>>;
/** What a runtime holds of now, without history: `activityNow`'s answer. */
export type ActivityNow = Immutable<Infer<typeof Wire.now>>;
export type ActivityWindows = Immutable<Infer<typeof Wire.windows>>;
export type ActivityFinishedPlace = Immutable<Infer<typeof Wire.finishedPlace>>;
/** What a runtime holds of history, without its live tasks: `activityFinished`'s answer. */
export type ActivityFinished = Immutable<Infer<typeof Wire.finished>>;
export type ActivityAttempt = Immutable<Infer<typeof Wire.attempt>>;
export type ActivityCompletion = Immutable<Infer<typeof Wire.completion>>;
/** What a source recorded of a workflow's runs. Null means the source could not read it whole. */
export type ActivityHistory = Immutable<Infer<typeof Wire.history>>;
