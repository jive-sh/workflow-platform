/**
 * THE PLATFORM'S OWN WORKFLOWS, which every app built on it has and none defines. Alex, 2026-11-22: "retention is supposed
 * to be configurable at the platform layer and something configurable for all tasks. not a bespoke workflow that every
 * implementation must define. perhaps there can be some notion of system workflows at the top level which can be
 * configured but not amended without changing the platform itself".
 *
 * `createWorkflowPlatform` defines each before any of the app's, so each is declared, measured, queued and shown like any
 * other workflow (`steps.ts`), at the top level, and marked as the platform's (`WorkflowDeclaration.system`). What the app
 * sets of one is its schedule (`WorkflowProject.systemSchedules`), its run limit (the limits table, as for any workflow)
 * and the settings it inherits from the app (`WorkflowProject.settings`). What it cannot do is define a workflow of its
 * name or hold it as a step (`steps.ts` `refuseSystem`): changing its steps is changing the platform.
 *
 * The app's engine runs each one's layer (`SystemWorkflows.layer`) and its scheduler starts each one's run on its
 * schedule (`SystemWorkflows.workflows`), as it starts any workflow of its own on a timer.
 *
 *   Retention  every hour, deletes each finished run's step records once past what its steps keep (`retention.ts`).
 */
import { Effect, Layer, Schema } from 'effect';
import type { Retention, RetentionPass } from './retention';
import type { makeSteps } from './steps';

/** Each of the platform's own workflows, by name, and how often it runs where the app sets nothing: its first run after the app's start, then every `everySeconds`. */
export const SYSTEM_WORKFLOW_SCHEDULES = {
  Retention: { everySeconds: 3600, firstAfterSeconds: 300 },
} as const;

export type SystemWorkflowName = keyof typeof SYSTEM_WORKFLOW_SCHEDULES;

/** What an app sets of a system workflow's schedule (`WorkflowProject.systemSchedules`). */
export interface SystemSchedule {
  readonly everySeconds: number;
}

/** One pass of retention as its step's result (`RetentionPass`). */
const RetentionPassResult = Schema.Struct({ records: Schema.Number, parts: Schema.Number, runTasks: Schema.Number, runTaskNotes: Schema.Number });

/** What a pass deleted, in the words its step record keeps as its reason. Pure. */
export const retentionPassWords = (p: RetentionPass): string => {
  const n = (x: number, one: string, many: string) => `${x.toLocaleString('en-US')} ${x === 1 ? one : many}`;
  return `deleted ${n(p.records, 'step record', 'step records')}, ${n(p.parts, 'per-item part', 'per-item parts')} of them, and ${n(p.runTasks, 'task that was a run', 'tasks that were runs')} with ${n(p.runTaskNotes, 'note', 'notes')}`;
};

/** A schedule as the app set it, checked where it enters: a whole number of seconds, at least one. */
const checkedEvery = (name: SystemWorkflowName, set: SystemSchedule | undefined): number => {
  if (set === undefined) return SYSTEM_WORKFLOW_SCHEDULES[name].everySeconds;
  if (!(Number.isInteger(set.everySeconds) && set.everySeconds >= 1)) throw new Error(`${name}: its schedule must be a whole number of seconds, at least 1, not ${set.everySeconds}`);
  return set.everySeconds;
};

/** The platform's own workflows, defined on one app's platform. */
export const makeSystemWorkflows = <R>(deps: {
  readonly define: ReturnType<typeof makeSteps<R>>['oneStepSystemWorkflow'];
  readonly retention: Retention;
  readonly schedules: Readonly<Partial<Record<SystemWorkflowName, SystemSchedule>>> | undefined;
}) => {
  const unknown = Object.keys(deps.schedules ?? {}).filter((name) => !(name in SYSTEM_WORKFLOW_SCHEDULES));
  if (unknown.length > 0) throw new Error(`the app sets a schedule for ${unknown.join(', ')}, which is none of the platform's own workflows (${Object.keys(SYSTEM_WORKFLOW_SCHEDULES).join(', ')})`);
  const retention = deps.define({
    at: import.meta.path,
    description: "Every hour: each finished run's step records deleted once past the days its steps keep them, set on the app, a workflow or a step; and the tasks that were those runs.",
    stepDescription: "Deletes each finished run's step records past its retention, a chunk a transaction, and says how many went.",
    reason: retentionPassWords,
  }, 'Retention', 'Prune', RetentionPassResult, Effect.suspend(() => deps.retention.prune(Date.now() / 1000)));
  const workflows = [
    { name: retention.name, everySeconds: checkedEvery('Retention', deps.schedules?.Retention), firstAfterSeconds: SYSTEM_WORKFLOW_SCHEDULES.Retention.firstAfterSeconds, run: retention.run, start: retention.start },
  ] as const;
  return { workflows, layer: Layer.mergeAll(retention.layer) };
};

export type SystemWorkflows = ReturnType<typeof makeSystemWorkflows<unknown>>;
