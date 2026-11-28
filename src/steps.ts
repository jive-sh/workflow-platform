/**
 * THE ONE WAY TO DEFINE A WORKFLOW AND ITS STEPS.
 *
 * A workflow states its steps and the item it works on, and each step states
 * whether it needs an agent; nothing else defines a step. Every run of every step goes through the same code here, which
 * writes its one record (`storage/step-records.ts`): start, end, outcome, tokens, compiles, and a heartbeat while an agent
 * works. A dashboard derives all it says from those records and these declarations.
 *
 *   const PICK = defineStep({ name: 'Pick', runs: 'deterministic', description: '...', at: import.meta.path, success: Schema.Number });
 *   export const MyWorkflow = defineWorkflow({ description: '...', at: import.meta.path, steps: () => [PICK],
 *     graph: () => [{ from: RUN_STARTS, to: PICK.name, when: 'each run' }, { from: PICK.name, to: RUN_ENDS, when: 'always' }] })('My workflow', { payload, success, error, idempotencyKey });
 *   ... yield* PICK.run(Effect.gen(...)); a repeating step gives its number: PICK.run(body, { call: 2 })
 *
 * Its `graph` says which step can follow which, and when, in plain words (`StepEdge`): a dashboard draws it, and a run that
 * takes an edge it does not declare fails in tests.
 *
 * A step can name the run's item from its result (`subject`), usually at Pick, and later steps inherit it. When the run
 * ends the definer records each item's real outcome (`outcomes`). A workflow with an agent step and a list of work needs no
 * trigger: the trigger (`keep-running.ts`) keeps its budget's number of runs of it going, so its payload is `{ run }`.
 *
 * AN ITEM IS TESTED BEFORE AN AGENT SEES IT. Alex, 2026-11-04: "work in the queue should probably undergo an initial round
 * of testing before the work gets handed to an agent". A no-agent test step (`defineItemTest`) comes before a workflow's
 * first agent step: an item that passes now is finished, with no agent and no tokens; one that fails gives the agent the
 * exact failure as its input; one that cannot be tested says why.
 *
 * An agent call needs `AgentStep`, which only a step that runs agentically (`runs: 'agentic'`) provides, so it cannot compile anywhere else.
 *
 * A RUN CLAIMS ITS AGENTS FOR THE REST OF ITS RUN (`claimAgentsOrEnd`): a workflow with an agent step claims 1, or the
 * number it declares (`agentsClaimed`), at a run's first agent step, against the agents' limit of the workflow at the top
 * of the run, and holds it through every step until the run ends. A run that finds no claim free never waits: its task goes to the back of its
 * queue, marked as needing an agent, and the run ends, so the next task can start. A sub-workflow step that keeps its agent
 * until its run ends (`agentKeptUntilThisRunEnds`) has the claim its workflow's run takes held by the run of that step, so
 * the step's next call finds it held, and no other run can take it between them.
 *
 * A RUN LIMIT ENDS THE RUNS PAST IT, NOT ONLY THE RUNS STARTED. Before each agent step, a run its workflow's budget has no
 * room for ends: oldest runs keep their places, so with 10 going and a budget of 5 exactly the newest 5 end, and no two runs
 * have to agree on anything. No agent call is cut off. The check is part of the step's activity, so a resumed run decides
 * the same way. The step fails with `STOOD_DOWN`, and the run ends through its failure path, or through its normal one where
 * it asks `isStoodDown`.
 *
 * EVERY ITEM IS A TASK, in one of four statuses read from its notes (`tasks.ts`). A Pick orders its own candidates through `pickOrder`, or
 * takes its queue's head; a Pick that finds nothing waits for an event that can change that (`picked`, `pick-wakes.ts`),
 * so a run never ends for want of an item.
 *
 * WHAT A STEP USES IS MEASURED, never reported (`step-meter.ts`): time, tokens, CPU, peak memory, files written and
 * compiles, on its one record. A step working on items says which: `subject` names the run's one, `eachItem` gives a batch
 * step one record per item, and a step whose work no one item owns declares `shared` rather than dividing it up.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Cause, Context, Data, Duration, Effect, Exit, pipe, Result, Schedule, Schema, Semaphore } from 'effect';
import { Activity, DurableClock, Workflow, WorkflowEngine } from 'effect/workflow';
import { describeFailure, startAndEnd } from './failure';
import { oneLine, standardReason } from './reasons';
import type { ProcessIdentity, UsageSink } from './project';
import type { PickWakes } from './pick-wakes';
import { filesChanged, type StepFiles, type TreeHashes, type Undone } from './step-files';
import { edgeDeclared, RUN_ENDS, RUN_STARTS, type StepEdge } from './graph';
import { meterClosed, meterOpened, StepMeter } from './step-meter';
import { runLimit, type LimitStore, type WorkflowLimits } from './storage/budgets';
import type { EngineRecords } from './storage/engine-records';
import { AGENT_BEAT_MS, noSpend, type StepRecords, type StepScope, type StepSpend } from './storage/step-records';
import type { InputRecords } from './storage/input-records';
import type { StorageError } from './storage/storage-error';
import { claimsCounting, type AgentClaim, type AgentClaims, type RunOf } from './storage/agent-claims';
import { checkedSettings, stepSetting, type InheritedSettings } from './settings';
import { inPickOrder, listOf, queueOrder, STOOD_DOWN_OUTCOME, type PendingWork, type TaskInputs, type TaskRef, type Tasks, type TaskSummary } from './tasks';

export { A_STEP_FAILS, edgeDeclared, isRetry, RUN_ENDS, RUN_STARTS, type StepEdge } from './graph';

/** Where a workflow or step is defined, for its link: a file relative to the project's source root, and a text on the line. */
export interface SourceRef {
  readonly path: string;
  readonly anchor: string;
}

/** A request's usage as the model's API reports it. */
export interface ApiUsage {
  readonly input_tokens?: number | null;
  readonly cache_read_input_tokens?: number | null;
  readonly cache_creation_input_tokens?: number | null;
  readonly output_tokens?: number | null;
}

/** Provided only inside a step that runs agentically; an agent call reports what it spent through it. */
export class AgentStep extends Context.Service<AgentStep, {
  /** A request's usage so far, by the message it belongs to, as it arrives: the step's record shows it at once. */
  readonly usage: (message: string, model: string | null, usage: ApiUsage) => void;
  /** A finished call's final figures, which replace its running sum. */
  readonly report: (spent: Partial<StepSpend>) => void;
  /** What the agent asked its tools to do, which attributes the files it changed. */
  readonly touched: (toolInputs: ReadonlyArray<string>) => void;
  /** The model it runs on: its own, or what its workflows above set (`settings.ts`). */
  readonly model: string;
  /** What the step waits on that is not its agent, on its record; null once it no longer waits. */
  readonly waiting: (why: string | null) => void;
}>()('AgentStep') {}

/** The outcome of an item its test passed: finished, with no agent. */
export const CLEARED_BY_TEST = 'cleared by its test, no agent';

/** What an agent step fails with when its run is one too many for its workflow's budget. Stored as the step's result. */
export const STOOD_DOWN = 'stood down: its workflow has more runs going than its budget';
/**
 * What a step waiting for work or for an agent fails with when its process hands its runs to the next one
 * (`pick-wakes.ts` `releaseWaiting`): its run stands down untried, and the next process starts one.
 */
export const HANDED_OVER = 'stood down: its process is handing its runs to the next';
/**
 * What a step of a run a sub-workflow step started fails with once the run above it has ended: nothing is left to read its
 * result, so it does no more work. Two runs of Write C went on writing, an agent each, for ten minutes after the runs of
 * Decompile above them had failed (2026-11-19).
 */
export const ABOVE_ENDED = 'stood down: the run above it has ended';
/**
 * What a run fails with where it can claim no agent at its first agent step (`claimAgentsOrEnd`), or holds one that can no longer be
 * used before its next agent call (`beforeAgentCall`): its task, where it has one, went to the back of its queue, marked
 * as needing an agent, and the run gives its slot up.
 */
export const NEEDS_AN_AGENT_STOOD_DOWN = 'stood down: no agent was free, so its task went to the back of its queue, marked as needing one';
/**
 * What an agent step fails with where no model is set on it or on any workflow above it (`settings.ts`): a fault in the
 * declarations, not in its item, so its run stands down untried, and its task is neither charged a failed try nor blocked.
 * As a plain failure it blocked three Decompile tasks for good (2026-11-21, 22:13 to 22:35 UTC): their inputs never change
 * when a model is set, so "nothing new since its last failed try" never lapsed.
 */
export const NO_MODEL_STOOD_DOWN = 'stood down: no model is set on its agent step or on any workflow above it, so it took no agent';
export const isStoodDown = (failure: unknown): boolean =>
  failure === STOOD_DOWN || failure === HANDED_OVER || failure === ABOVE_ENDED || failure === NEEDS_AN_AGENT_STOOD_DOWN || failure === NO_MODEL_STOOD_DOWN;

/** Why no agent can be had at an agents' limit of 0, in words. */
export const AGENTS_LIMIT_ZERO = "its agents' limit is 0";

/**
 * Whether a run may claim an agent now (`claimAgentsOrEnd`). Where it may, `limit` is the agents' limit its claim must still
 * fit under as it is taken (`AgentClaims.takeAgentClaim`), none for no limit. Where not, `why` is what its task's mark says,
 * and in words one of two reasons, or neither where the limits could not be read: `unavailable`, why none can be had until
 * a limit or a reading changes (an agents' limit of 0, the spending limit); `inUse`, that every agent its limit allows is
 * claimed by other runs, so one frees when one of their claims ends.
 */
export type AgentSlot = { readonly free: true; readonly limit?: number } | { readonly free: false; readonly why: string; readonly unavailable: string | null; readonly inUse: string | null };

/** That every agent a limit allows is claimed, in words. Pure. */
const agentsInUse = (agents: number): string => `its ${agents === 1 ? 'agent is' : `${agents} agents are`} in use`;

/** Whether a run is surplus: it is past the budget in the workflow's runs, oldest first. A run not listed is not counted. Pure. */
export const surplusRun = (oldestFirst: ReadonlyArray<string>, run: string, budget: number): boolean => oldestFirst.indexOf(run) >= budget;
/**
/**
 * WHAT A STEP IS, as a page says it in words. Alex, 2026-11-19: "there are different kinds of workflow steps. like a check,
 * like a sub workflow."
 *
 *   step          does part of the work;
 *   check         decides whether the work passes;
 *   sub-workflow  a workflow used as a step of another workflow (`StepDeclaration.workflow` names it).
 */
export const STEP_KINDS = ['step', 'check', 'sub-workflow'] as const;
export type StepKind = (typeof STEP_KINDS)[number];

/**
 * HOW A STEP RUNS, a separate question from what it is. Alex, 2026-11-19: "rather than 'no ai' or 'agent' I think a step
 * should be labeled as one of the following 'deterministic', 'agentic' or 'classification' where that third option allows
 * for steps which use a separate classifier model".
 *
 *   deterministic   code only;
 *   agentic         an agent does it, on the agent its run claimed as it started (`claimAgentsOrEnd`);
 *   classification  a separate classifier model decides.
 *
 * A step or a check is any of the three. A sub-workflow step states none: its workflow's own steps state theirs.
 */
export const STEP_RUNS = ['deterministic', 'agentic', 'classification'] as const;
export type StepRuns = (typeof STEP_RUNS)[number];

/** A step's kind, from its declaration: the kind it states, a check where it is its workflow's test, a step otherwise. Pure. */
export const stepKindOf = (s: Pick<StepDeclaration, 'test' | 'kind'>): StepKind => s.kind ?? (s.test === true ? 'check' : 'step');

/**
 * A STEP AS IT STATES ITSELF. What it sets of the settings a workflow tree inherits (`settings.ts`) is its own: an agent
 * step's model, how long its records are kept, and, for a sub-workflow step, what every step under it inherits.
 */
export interface StepDeclaration extends InheritedSettings {
  readonly name: string;
  /** How it runs; none for a sub-workflow step. */
  readonly runs: StepRuns | null;
  /** What it is where it is not a plain step (`stepKindOf`). */
  readonly kind?: 'check' | 'sub-workflow';
  /** For a sub-workflow step: the workflow it runs, by name. */
  readonly workflow?: string;
  /** For a sub-workflow step: whether its workflow has an agent step, at any depth under it. */
  readonly agentUnder?: () => boolean;
  /**
   * For a sub-workflow step: its workflow runs on its own trigger (its queue, its inputs, a timer), and no run of this one
   * starts it (`defineWorkflowStep`). Its runs and limits are its own; absent, a run of this one starts it and waits.
   */
  readonly runsOnItsOwnTrigger?: true;
  /**
   * For a sub-workflow step: the agent claim its workflow's run takes (`claimAgentsOrEnd`) is held by the run of this step's
   * workflow, from that claim until that run ends, not until the sub-workflow's run ends. Its next call, and the steps
   * between, keep the agent: no other run can take it in between. The default in effect since 2026-11-24, which Alex can
   * overrule: Decompile's run keeps the agent its Write C took through each Byte check, so a function goes on to its next
   * round rather than to the back of the queue, losing the refusal that round was to act on. Of 752 functions with a Write C
   * round in the week to 2026-11-22, 309 went to a second, with about 6 Byte checks between rounds each.
   */
  readonly agentKeptUntilThisRunEnds?: true;
  /** Whether this is the no-agent test an item goes through before any agent sees it. */
  readonly test?: boolean;
  /** One line on what it does, for its hover. */
  readonly description: string;
  /** Its link: the agent's prompt file, or the line that defines it. */
  readonly source: SourceRef;
  /** Whether its work is shared across items, so no item is charged for it. */
  readonly shared?: boolean;
  /** Whether it is a batch, with one record per item. */
  readonly perItem?: boolean;
  /** Whether it picks its run's work, waiting while there is none. */
  readonly picks?: boolean;
  /** Whether its result names the item its run works on (`subject`), which later steps inherit. */
  readonly namesItem?: boolean;
  /** The paths, from the project's root, whose changed files are counted to it: where it may write and where it writes. */
  readonly writes?: ReadonlyArray<string>;
}

/** What the test said of an item: it passes now, the exact failure the agent gets, or why it cannot be tested. */
export const ItemTest = Schema.Union([
  Schema.Struct({ result: Schema.Literal('passes'), detail: Schema.String }),
  Schema.Struct({ result: Schema.Literal('fails'), failure: Schema.String }),
  Schema.Struct({ result: Schema.Literal('cannot'), why: Schema.String }),
]);
export type ItemTest = typeof ItemTest.Type;

/** What became of one item when its run ended. */
export interface RunOutcome {
  /** The run's own item when absent. */
  readonly subject?: string;
  readonly outcome: string;
  /** Whether this ended the item's work: recovered, provided, fixed. */
  readonly finished: boolean;
  /**
   * Why the run's step blocked the item, where it did: no run starts on it again until a step or a person returns it to
   * the queue (`tasks.ts` `requeue`). Absent, it goes back to the queue.
   */
  readonly blocked?: string;
}

/** The check a workflow's finished items must pass, in plain words, and whether an outcome reached it. */
export interface WorkflowGate {
  readonly says: string;
  readonly judged: (outcome: string) => boolean;
}

/** What a workflow works on: one item per run or several, or, stated, none. */
export type WorkflowItem<Result> =
  | { readonly item: null }
  | {
    /** Its name for one, as a page says it: "function", "Windows call". */
    readonly item: string;
    /** A page's word for a finished one: "recovered", "provided", "fixed". */
    readonly finishedWord: string;
    /** From the run's result, each item's real outcome. */
    readonly outcomes: (result: Result) => ReadonlyArray<RunOutcome>;
    /** What accuracy means for it: the gate, and which outcomes that gate judged. A finished item is one that passed. */
    readonly gate?: WorkflowGate;
  };

/**
 * WHAT A WORKFLOW RUNS ON, so it runs only when that changed. Alex approved it on 2026-11-12: "a workflow declares its
 * inputs and runs only when they change; each result is stored under its inputs and reused. A timer is only a fallback
 * check for changes." `read` gives a fingerprint of everything its result depends on, cheap to take; the trigger starts a
 * run only when it differs from its last successful run's (`runIfInputsChanged`).
 */
export interface WorkflowInputs<R> {
  /** What its inputs are, in plain words, for its page. */
  readonly says: string;
  readonly read: () => Effect.Effect<string, unknown, R>;
}

/**
 * A workflow as it states itself. `R` is what its list of work runs under. What it sets of the settings a workflow tree
 * inherits (`settings.ts`), every step under it inherits, unless a step sets its own.
 */
export interface WorkflowDeclaration<R = never> extends InheritedSettings {
  readonly name: string;
  readonly description: string;
  readonly source: SourceRef;
  readonly steps: () => ReadonlyArray<StepDeclaration>;
  /** The item it works on and the word for a finished one; none where it works on no single item. */
  readonly item: string | null;
  readonly finishedWord: string | null;
  readonly gate: WorkflowGate | null;
  /** Starts one run, for the trigger alone. */
  readonly start: (run: string) => Effect.Effect<unknown, unknown, WorkflowEngine.WorkflowEngine>;
  /**
   * ITS LIST, in one of two kinds (`TaskStore.recordListing`). `pending`: its work left; an item that leaves it without a
   * passing final check is no longer its task, and a done one it lists again goes back to its queue. `items`: every item
   * it has a task for, done or not; its tasks' statuses move only by its runs and by calls. A workflow with an agent step
   * and a list runs only on its list.
   */
  readonly pending?: () => Effect.Effect<PendingWork, unknown, R>;
  readonly items?: () => Effect.Effect<ReadonlyArray<string>, unknown, R>;
  /** Its Pick takes the first task of its queue it can claim (`tasks.ts` `queueOrder`), so a dashboard lists that queue. */
  readonly picksQueueHead?: true;
  /**
   * The workflows whose results become its tasks: the edges between them in the step graph of a workflow made of
   * workflows (`graphOfFeeds`). A workflow used as a step of another needs none: it is drawn inside that one.
   */
  readonly fedBy?: ReadonlyArray<string>;
  /**
   * For a workflow made of workflows (`isMadeOfWorkflows`), the step that does its main work: the one whose tasks its box
   * shows, counted under that step's own workflow. None, and its box shows no tasks.
   */
  readonly mainStep?: string;
  /** Its step graph (`StepEdge`); none until it declares one. */
  readonly graph?: () => ReadonlyArray<StepEdge>;
  /** What it runs on (`WorkflowInputs`); none until it declares them, and it runs whenever its trigger says. */
  readonly inputs?: WorkflowInputs<R>;
  /**
   * What each of its tasks runs on now, by item (`TaskInputs`): a task whose last run left it with these, and no note since,
   * is not run again. None, and every task is run again.
   */
  readonly taskInputs?: () => Effect.Effect<ReadonlyMap<string, TaskInputs>, unknown, R>;
  /** Starts a run on `payload`, waiting for it to end or not. */
  readonly startOn: (payload: object, options: { readonly wait: boolean }) => Effect.Effect<void, unknown, WorkflowEngine.WorkflowEngine>;
  /** The engine's id for the run on `payload`: what its step records and its end carry. */
  readonly executionIdOf: (payload: object) => Effect.Effect<string>;
  /**
   * One of the platform's own workflows (`system-workflows.ts`), which every app has and none defines: its steps change
   * only with the platform, and it is no step of an app's workflow.
   */
  readonly system?: true;
  /** How many agents each of its runs claims, where it declares more than its agent step's one (`agentsClaimedBy`). */
  readonly agentsClaimed?: number;
}

/**
 * HOW MANY AGENTS A RUN OF A WORKFLOW CLAIMS FOR ITS WHOLE RUN: the number it declares, else 1 where it has an agent step of
 * its own, else none. A workflow whose agent steps are all under its sub-workflow steps claims none itself: each of those
 * workflows claims its own. Pure.
 */
export const agentsClaimedBy = (d: Pick<WorkflowDeclaration<unknown>, 'agentsClaimed' | 'steps'>): number =>
  d.agentsClaimed ?? (d.steps().some((s) => s.runs === 'agentic') ? 1 : 0);

/** A run not started: its workflow's run limit was reached. What a start that waits for its result fails with. */
export class RunLimitReached extends Data.TaggedError('RunLimitReached')<{ readonly workflow: string; readonly limit: number }> {}

/** How often a workflow's refused starts are said, at most: a timer at 0 would say it every turn. */
const REFUSED_SAID_EVERY_MS = 10 * 60 * 1000;

/**
 * A WORKFLOW'S RUN LIMIT, whatever starts it: for one its budget keeps going, its run limit or its agents' limit
 * (`runLimit`); for any other its run limit, none meaning no limit. 0 starts nothing new. Pure.
 */
export const runLimitOf = (d: Pick<WorkflowDeclaration<unknown>, 'pending' | 'items' | 'steps'>, limits: WorkflowLimits): number | null =>
  keptRunningByItsBudget(d) ? runLimit(limits) : limits.runs;

/** Whether a workflow declares a list, of either kind: it has tasks and a queue. Pure. */
export const hasAList = (d: Pick<WorkflowDeclaration<unknown>, 'pending' | 'items'>): boolean => d.pending !== undefined || d.items !== undefined;

/** Whether a step uses an agent: it is an agent step, or a sub-workflow step whose workflow has one at any depth. Pure. */
export const stepUsesAnAgent = (s: Pick<StepDeclaration, 'runs' | 'agentUnder'>): boolean => s.runs === 'agentic' || s.agentUnder?.() === true;

/** Whether a workflow's budget rules it: a declared list, and an agent step of its own or under a sub-workflow step. Pure. */
export const keptRunningByItsBudget = (d: Pick<WorkflowDeclaration<unknown>, 'pending' | 'items' | 'steps'>): boolean =>
  hasAList(d) && d.steps().some(stepUsesAnAgent);


/**
 * The workflows a run of another starts as one of its steps (`defineSubWorkflow`): each of their runs is part of the run
 * above it, which a count takes once, and they have no limit of their own. A step on its own trigger is not one. Pure.
 */
export const startedAsSteps = (declared: ReadonlyArray<{ readonly steps: () => ReadonlyArray<Pick<StepDeclaration, 'workflow' | 'runsOnItsOwnTrigger'>> }>): ReadonlySet<string> =>
  new Set(declared.flatMap((d) => d.steps().flatMap((s) => (s.workflow === undefined || s.runsOnItsOwnTrigger === true ? [] : [s.workflow]))));

/**
 * Whether every step of a workflow is another workflow on its own trigger: it starts no run of its own, and its runs, agents
 * and costs are its steps', added up. Pure.
 */
export const isMadeOfWorkflows = (d: { readonly steps: () => ReadonlyArray<Pick<StepDeclaration, 'runsOnItsOwnTrigger'>> }): boolean => {
  const steps = d.steps();
  return steps.length > 0 && steps.every((s) => s.runsOnItsOwnTrigger === true);
};

/**
 * WHETHER A WORKFLOW'S TASKS ARE ITS RUNS, one task a run (`tasks.ts` `runStarted`): it works on no item, has runs of its
 * own (it is not made of workflows), and runs on its own trigger, never as a step another workflow's run starts, whose
 * tasks are that workflow's passing through it. Alex, 2026-11-21: "a workflow is a workflow". Pure.
 */
export const tasksAreRuns = (
  d: { readonly name: string; readonly item: string | null; readonly steps: () => ReadonlyArray<Pick<StepDeclaration, 'workflow' | 'runsOnItsOwnTrigger'>> },
  declared: ReadonlyArray<{ readonly steps: () => ReadonlyArray<Pick<StepDeclaration, 'workflow' | 'runsOnItsOwnTrigger'>> }>,
): boolean => d.item === null && !isMadeOfWorkflows(d) && !startedAsSteps(declared).has(d.name);

/** A file's code as a process loaded it: its content's hash, and when it last changed, unix seconds. */
export interface FileCode {
  readonly hash: string;
  readonly changed: number;
}

/** A workflow's version (`makeSteps` `versionOf`): the hash of its code loaded now, and when the newest of it changed. */
export interface WorkflowVersion {
  readonly version: string;
  readonly since: number;
}

/** An unfinished run of a workflow with an agent step. */
export interface AssignedRun {
  readonly workflow: string;
  readonly run: string;
  readonly step: string;
  readonly subject: string | null;
  /** When it started, unix seconds. */
  readonly started: number;
}

const CurrentMeter = Context.Reference<StepMeter | null>('CurrentStepMeter', { defaultValue: () => null });

/**
 * Whether this run stands down before its next agent call, whether its Pick, finding nothing, waits for work, and whether an
 * agent slot is free for it now.
 */
export interface AgentBudgetRules {
  readonly standsDown: (workflow: string, run: string) => Effect.Effect<boolean>;
  readonly waitsForWork: (workflow: string, run: string) => Effect.Effect<boolean>;
  /**
   * The agents the other runs under its top workflow claim now are fewer than that workflow's agents' limit; why not, when
   * they are not. With no run (`null`), whether a run of the workflow, such as one its Pick would start work for, could claim one.
   */
  readonly agentSlot: (workflow: string, run: string | null) => Effect.Effect<AgentSlot>;
}

/** A workflow: what it states about itself, then `Workflow.make`'s own name and options. */
type WorkflowBody = (payload: object, executionId: string) => Effect.Effect<unknown, unknown, unknown>;
interface RunnableWorkflow {
  readonly execute: (payload: object, options?: { readonly discard: true }) => Effect.Effect<unknown, unknown, WorkflowEngine.WorkflowEngine>;
  readonly executionId: (payload: object) => Effect.Effect<string>;
  readonly toLayer: (execute: WorkflowBody) => unknown;
}

/** The definer of one project's workflows and steps, on its stores. */
export const makeSteps = <R>(deps: {
  readonly sourceRoot: string;
  readonly stepRecords: StepRecords;
  readonly engine: EngineRecords;
  readonly tasks: Tasks;
  readonly wakes: PickWakes;
  readonly budgets: LimitStore;
  readonly stepFiles: StepFiles;
  readonly CurrentStepUsage: Context.Reference<UsageSink | null>;
  readonly isTransientFailure: (failure: unknown) => boolean;
  /** This process, to tell its own records from another's. */
  readonly thisProcess: () => ProcessIdentity;
  readonly inputs: InputRecords;
  /** A workflow's queue changed with no wake of its Picks: one of them claimed an item (`queue-counts.ts`). */
  readonly queueChanged: (workflow: string) => void;
  /** Why the spending limit withholds every agent now, in words; none while it holds nothing (`spending-limit.ts`). */
  readonly spendingHoldsAgents: () => Effect.Effect<string | null>;
  /** Each run's claim on its top workflow's agents (`storage/agent-claims.ts`). */
  readonly claims: AgentClaims;
  /** What the app sets above every workflow (`WorkflowProject.settings`): an agent step's model where nothing below sets one. */
  readonly appSettings: InheritedSettings;
}) => {
  const { stepRecords: records, stepFiles } = deps;
  type Declaration = WorkflowDeclaration<R>;
  const DECLARED = new Map<string, Declaration>();
  /** The platform's own workflows, by name (`system-workflows.ts`): defined before any of the app's. */
  const SYSTEM = new Set<string>();
  /**
   * AN APP CANNOT AMEND ONE OF THE PLATFORM'S OWN WORKFLOWS: a definition of the same name, or one holding it as a step,
   * fails the app's start, naming what the app may set instead. Alex, 2026-11-22: "system workflows at the top level which
   * can be configured but not amended without changing the platform itself".
   */
  const refuseSystem = (name: string, what: string): void => {
    if (SYSTEM.has(name)) throw new Error(`${name} is one of the platform's own workflows, so ${what}: its schedule and run limit are the app's to set, and its steps change only with the platform`);
  };
  const PICKING = new Map<string, Semaphore.Semaphore>();
  const RUN_ENDED = new Set<() => void>();
  const undeclaredSaid = new Set<string>();
  /** Each workflow's run items a mark was refused for, said once (`markedAsNeedingAnAgent`). */
  const offItsListSaid = new Set<string>();
  /**
   * EACH RUN'S LAST STEP, as this process ran it, until the run ends. A run resumed from another process has none here, and
   * the records of that process say; a record this process wrote for a run that has ended is no step of this one. Read from
   * the records alone, a test that names no records file saw every step as a run's first, and two tests reusing a run's id
   * saw the other's last step.
   */
  const lastStepRan = new Map<string, { readonly step: string; readonly failed: boolean }>();
  const lastStepBefore = (run: string): Effect.Effect<{ readonly step: string; readonly failed: boolean } | null, StorageError> => {
    const ran = lastStepRan.get(run);
    if (ran !== undefined) return Effect.succeed(ran);
    return Effect.map(records.lastStepOf(run), (recorded) => {
      const self = deps.thisProcess();
      return recorded === null || (recorded.owner !== null && recorded.owner.pid === self.pid && recorded.owner.startedAt === self.startedAt) ? null : recorded;
    });
  };

  /**
   * A RECORD FAILING TO WRITE NEVER FAILS THE STEP IT MEASURES: what the store could not write is said, and the step goes
   * on with none (`null`).
   */
  const recorded = <A>(what: string, write: Effect.Effect<A, StorageError>): Effect.Effect<A | null> =>
    Effect.catchTag(write, 'StorageError', (e) => Effect.as(Effect.logError(`[step-runs] ${what}: ${e.reason}`), null));
  /** The same from a callback outside any effect (a heartbeat, usage as it arrives): run at once, never waited for. */
  const recordNow = (what: string, write: Effect.Effect<unknown, StorageError>): void => { Effect.runFork(recorded(what, write)); };

  /** A file's path relative to the project's source root, from its absolute path. */
  const sourcePath = (absolute: string) => path.relative(deps.sourceRoot, absolute).split(path.sep).join('/');

  /** Each file's code as this process loaded it (`codeOf`), by its absolute path. */
  const CODE_OF_FILE = new Map<string, FileCode>();
  /**
   * A FILE'S CODE AS THIS PROCESS LOADED IT, read once, when the first definition naming it is made: its content's hash, and
   * when it last changed. What a workflow's version is made of (`versionOf`). An unreadable file is code too: its hash says so.
   */
  const codeOf = (file: string): FileCode => {
    const known = CODE_OF_FILE.get(file);
    if (known !== undefined) return known;
    let code: FileCode;
    try {
      code = { hash: createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16), changed: fs.statSync(file).mtimeMs / 1000 };
    } catch {
      code = { hash: 'unreadable', changed: 0 };
    }
    CODE_OF_FILE.set(file, code);
    return code;
  };
  /** Each step's code (`defineStep`): the file that defines it, and an agent step's prompt file. */
  const STEP_CODE = new WeakMap<object, ReadonlyArray<FileCode>>();
  /** Each workflow's own file's code (`defineWorkflow`). */
  const WORKFLOW_CODE = new Map<string, FileCode>();
  const VERSIONS = new Map<string, WorkflowVersion>();
  /**
   * A WORKFLOW'S VERSION, THE CODE LOADED NOW: a hash of its own file and each of its steps' files (an agent step's prompt
   * included), in their order; a step that is a workflow counts by that workflow's version, never its files inlined. `since`
   * is when the newest of those files last changed. Read once per process, after every workflow is defined: a version
   * changes only with the code a process loads. Every step record of a run carries its run's version
   * (`StepRecords.openStepRun`).
   */
  const versionOf = (workflow: string, under: ReadonlySet<string> = new Set()): WorkflowVersion => {
    const known = VERSIONS.get(workflow);
    if (known !== undefined) return known;
    const d = DECLARED.get(workflow);
    if (d === undefined || under.has(workflow)) return { version: 'undeclared', since: 0 };
    const own = WORKFLOW_CODE.get(workflow) ?? { hash: 'unknown', changed: 0 };
    let since = own.changed;
    const parts = [own.hash, ...d.steps().map((s) => {
      if (s.workflow !== undefined) {
        const sub = versionOf(s.workflow, new Set([...under, workflow]));
        since = Math.max(since, sub.since);
        return `${s.name}>${sub.version}`;
      }
      const codes = STEP_CODE.get(s) ?? [];
      for (const c of codes) since = Math.max(since, c.changed);
      return `${s.name}:${codes.map((c) => c.hash).join(',')}`;
    })];
    const version = { version: createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 12), since };
    VERSIONS.set(workflow, version);
    return version;
  };

  /** The runs of these workflows not finished now, oldest first. */
  const runsOldestFirst = (workflows: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<string>, StorageError> => deps.engine.runsOldestFirst(workflows);
  /** The runs of a workflow not finished now, by the id its step records carry. */
  const runningRunIds = (workflow: string): Effect.Effect<ReadonlyArray<string>, StorageError> => deps.engine.runsOldestFirst([workflow]);
  /** Runs of a workflow not finished now. */
  const runningRuns = (workflow: string): Effect.Effect<number, StorageError> => deps.engine.runningRuns(workflow);

  /**
   * One item's part of a batch step: its own record under the step's, with its own time and CPU, and what it used added to
   * the step's. Outside a step it just runs the work.
   */
  const eachItem = <A, E, R2>(subject: string, work: Effect.Effect<A, E, R2>): Effect.Effect<A, E, R2> =>
    Effect.flatMap(CurrentMeter, (step) => {
      if (step === null) return work;
      return Effect.acquireUseRelease(
        Effect.gen(function* () {
          const id = step.record === null ? null : yield* recorded('open an item', records.openStepItem({ stepRun: step.record, subject }));
          const meter = new StepMeter(step.record, false, step.writes, step);
          meterOpened(meter);
          return { id, meter };
        }),
        ({ meter }) => pipe(work, Effect.provideService(deps.CurrentStepUsage, meter)),
        ({ id, meter }, exit) => Effect.gen(function* () {
          meterClosed(meter);
          if (id !== null) yield* recorded('close an item', records.closeStepItem({ id, outcome: Exit.isSuccess(exit) ? 'success' : Cause.hasInterrupts(exit.cause) ? 'interrupted' : 'failure', used: meter.used() }));
        }),
      );
    });

  /**
   * Whether this run should stand down before its next agent call, and whether its Pick, finding nothing it can claim, waits
   * for work rather than ending its run. A test supplies others.
   */
  /**
   * A declared workflow's limits: its run limit (`runLimitOf`, none for no limit), and its agents' limit where its budget
   * keeps it going (none for any other). None for one not declared, or with no store to read.
   */
  const limitsOf = (workflow: string): Effect.Effect<{ readonly runs: number | null; readonly agents: number | null } | null, StorageError> => {
    const d = DECLARED.get(workflow);
    if (d === undefined) return Effect.succeed(null);
    return Effect.map(deps.budgets.limitsOf(workflow), (limits) => (limits === null ? null : { runs: runLimitOf(d, limits), agents: keptRunningByItsBudget(d) ? limits.agents : null }));
  };
  /** Whether a run is past the runs its workflow's run limit keeps, oldest first; never where it has no run limit. */
  const pastItsRunLimit = (workflow: string, run: string): Effect.Effect<boolean, StorageError> =>
    Effect.flatMap(limitsOf(workflow), (w) => {
      const runs = w === null ? null : w.runs;
      return runs === null ? Effect.succeed(false) : Effect.map(runsOldestFirst([workflow]), (going) => surplusRun(going, run, runs));
    });

  /**
   * LIMITS THAT CANNOT BE READ GIVE NO NEW AGENT: a run does not stand down and its Pick waits, each until the next wake reads
   * them again, and a run that starts takes no claim and ends, saying why. Read as no limits, a store that failed would start
   * agents at 0.
   */
  const unreadLimits = <A>(workflow: string, held: (why: string) => A) => (e: StorageError): Effect.Effect<A> =>
    Effect.as(Effect.logError(`[budget] ${workflow}: its limits could not be read (${e.reason}); its runs wait`), held(e.reason));

  /**
   * THE RUN AT THE TOP OF A RUN: itself, or, for a run a sub-workflow step started, the run at the top of those above it
   * (`StepRecords.rootOfRun`). A workflow's limits govern every run under its runs, so a sub-workflow's agent claim counts
   * against the agents' limit of the workflow at the top (`claimAgentsOrEnd`). Kept while the run goes: it never changes.
   */
  const TOPS = new Map<string, { readonly run: string; readonly workflow: string }>();
  /** Each workflow's start with no run limit asked, by name: what a sub-workflow step starts it by (`defineSubWorkflow`). */
  const STARTS_AS_A_STEP = new Map<string, (payload: unknown) => Effect.Effect<unknown, unknown, unknown>>();
  const topOf = (workflow: string, run: string): Effect.Effect<{ readonly run: string; readonly workflow: string }, StorageError> => {
    const known = TOPS.get(run);
    if (known !== undefined) return Effect.succeed(known);
    return Effect.map(records.rootOfRun(run), (root) => {
      const top = root ?? { run, workflow };
      TOPS.set(run, top);
      return top;
    });
  };

  /**
   * THE AGENT CLAIMS THAT COUNT NOW, every workflow's: open, with the run at the top of each unfinished in the engine
   * (`storage/agent-claims.ts` `claimsCounting`). The runs holding an agent, as a page shows them.
   */
  const agentClaimsNow = (): Effect.Effect<ReadonlyArray<AgentClaim>, StorageError> =>
    Effect.map(Effect.all({ open: deps.claims.openAgentClaims(), live: deps.engine.unfinishedRuns() }), ({ open, live }) => claimsCounting(open, new Set(live.map((u) => u.run))));
  /** How many agents the runs under `workflow`'s runs claim now, the claim of the run `besides` left out. */
  const agentsClaimedAgainst = (r: { readonly workflow: string; readonly besides: string | null }): Effect.Effect<number, StorageError> =>
    Effect.map(Effect.all({ open: deps.claims.openAgentClaims(), live: runsOldestFirst([r.workflow]) }), ({ open, live }) =>
      claimsCounting(open.filter((c) => c.top.workflow === r.workflow && c.run !== r.besides), new Set(live)).reduce((n, c) => n + c.agents, 0));

  const AgentBudgets = Context.Reference<AgentBudgetRules>('AgentBudgets', {
    defaultValue: () => ({
      // Among its workflow's unfinished runs, oldest first, the run is past those its run limit keeps (`runLimit`). A run not
      // listed is not counted. A run a sub-workflow step started stands down with the run at its top.
      standsDown: (workflow, run) => pipe(
        topOf(workflow, run),
        Effect.flatMap((top) => Effect.zipWith(pastItsRunLimit(workflow, run), top.run === run ? Effect.succeed(false) : pastItsRunLimit(top.workflow, top.run), (own, above) => own || above)),
        Effect.catchTag('StorageError', unreadLimits(workflow, () => false)),
      ),
      waitsForWork: (workflow, run) => pipe(pastItsRunLimit(workflow, run), Effect.map((past) => !past), Effect.catchTag('StorageError', unreadLimits(workflow, () => true))),
      // The agents the other runs under the workflow at its top claim (`agentsClaimedAgainst`), against that workflow's
      // agents' limit: at 0 none is ever free, which no claim ending changes.
      agentSlot: (workflow, run) => pipe(
        run === null ? Effect.succeed({ run: null, workflow }) : topOf(workflow, run),
        Effect.flatMap((top: { readonly run: string | null; readonly workflow: string }) => Effect.flatMap(limitsOf(top.workflow), (w): Effect.Effect<AgentSlot, StorageError> => {
          const agents = w === null ? null : w.agents;
          if (agents === null) return Effect.succeed({ free: true });
          if (agents === 0) return Effect.succeed({ free: false, why: AGENTS_LIMIT_ZERO, unavailable: AGENTS_LIMIT_ZERO, inUse: null });
          return Effect.map(agentsClaimedAgainst({ workflow: top.workflow, besides: run }), (held): AgentSlot =>
            (held < agents ? { free: true, limit: agents } : { free: false, why: agentsInUse(agents), unavailable: null, inUse: agentsInUse(agents) }));
        })),
        Effect.catchTag('StorageError', unreadLimits(workflow, (why): AgentSlot => ({ free: false, why: `its limits could not be read (${why})`, unavailable: null, inUse: null }))),
      ),
    }),
  });

  /** The task a run at the top works on: its workflow's, where that workflow has a list, on the run's item; none otherwise. */
  const taskOfTop = (top: { readonly run: string; readonly workflow: string }): Effect.Effect<TaskRef | null> => {
    const d = DECLARED.get(top.workflow);
    if (d === undefined || !hasAList(d)) return Effect.succeed(null);
    return Effect.map(Effect.orElseSucceed(records.subjectOfRun(top.run), () => null), (item) => (item === null ? null : { workflow: top.workflow, item }));
  };

  /**
   * Marks the task of the run at the top as needing an agent; whether it was marked (a run with no task, or no store, is not).
   *
   * ONLY A TASK ITS PICK READS IS MARKED (`tasks.ts` `readByItsPick`). A mark on any other passes over nothing: the run
   * ends, the next takes the same work and ends the same way. Fix conflicts' runs named conflicts while its list named
   * functions, and it took the same 3 names 907 times in 75 minutes (2026-11-20). Such a run is a fault in its workflow,
   * which names its run's item differently from its list: in a test it fails the run, and live it is said once, and the
   * run ends unmarked, as a run with no task does. A task whose state cannot be read is marked as before.
   */
  const markedAsNeedingAnAgent = (top: { readonly run: string; readonly workflow: string }, step: string, why: string): Effect.Effect<boolean> =>
    Effect.flatMap(taskOfTop(top), (task) => {
      if (task === null) return Effect.succeed(false);
      return Effect.flatMap(Effect.orElseSucceed(deps.tasks.readByItsPick(task), () => true), (read) => {
        if (read) return deps.tasks.markNeedsAgent({ task, by: { workflow: top.workflow, run: top.run, step }, why });
        const fault = `${top.workflow}: its run ${top.run} works on ${task.item}, which is not a task its Pick reads (not on its list, nor returned to its queue), so a mark at ${step} would pass over nothing; it ends unmarked`;
        if (process.env.NODE_ENV === 'test') return Effect.die(new Error(fault));
        if (!offItsListSaid.has(`${top.workflow}\n${task.item}`)) {
          offItsListSaid.add(`${top.workflow}\n${task.item}`);
          console.error(`[agents] ${fault}`);
        }
        return Effect.succeed(false);
      });
    });

  /**
   * WHY NO AGENT CAN BE HAD FOR A WORKFLOW'S RUNS NOW, until a limit or a reading changes, in words; none where one can: the
   * spending limit holds, or its agents' limit is 0. While it says so and its Pick would pass over every task in its queue,
   * no run of it starts, and a Pick that finds nothing ends its run (`whyNoRunCanTakeWork`).
   */
  const agentsUnavailable = (workflow: string): Effect.Effect<string | null> => Effect.gen(function* () {
    const held = yield* deps.spendingHoldsAgents();
    if (held !== null) return held;
    const limits = yield* Effect.orElseSucceed(limitsOf(workflow), () => null);
    return limits !== null && limits.agents === 0 ? AGENTS_LIMIT_ZERO : null;
  });

  /** Whether a run of a workflow may claim an agent now (`AgentSlot`): the spending limit first, then its top workflow's agents. */
  const agentSlotNow = (workflow: string, run: string | null): Effect.Effect<AgentSlot> => Effect.gen(function* () {
    const held = yield* deps.spendingHoldsAgents();
    if (held !== null) return { free: false, why: held, unavailable: held, inUse: null };
    return yield* (yield* AgentBudgets).agentSlot(workflow, run);
  });

  /**
   * WHY NO AGENT IS FREE FOR A WORKFLOW'S PICK NOW, in words; none where one is, or its limits could not be read: none can be
   * had (`agentsUnavailable`), or every agent its agents' limit allows is claimed. While it says so, its Pick passes over its
   * tasks marked as needing an agent, and those with nothing new since their last run (`queueNow`, `pickOrder`, `tasks.ts`
   * `passedOverWithoutAnAgent`): a run on one would only find no agent to claim again. It takes them in their queue's order
   * once an agent is free, woken by a claim ending (`endClaims`). Taken while every agent was claimed, a marked task would be
   * picked, marked and put back again at once, as Fix conflicts' 3 tasks were 907 times in 75 minutes (2026-11-20).
   */
  const whyNoAgentIsFree = (workflow: string): Effect.Effect<string | null> =>
    Effect.map(agentSlotNow(workflow, null), (slot) => (slot.free ? null : slot.unavailable !== null ? slot.unavailable : slot.inUse));

  /** One claim taken at a time per top workflow in this process; the store's statement keeps processes apart (`takeAgentClaim`). */
  const CLAIMING = new Map<string, Semaphore.Semaphore>();

  /**
   * A RUN THAT CAN HAVE NO AGENT ENDS, AND NEVER WAITS: it marks its task as needing an agent, which puts it at the back of
   * its queue (`tasks.ts` `markNeedsAgent`), and fails with `NEEDS_AN_AGENT_STOOD_DOWN`, giving its run slot to the next
   * task. A run with no task, or no store to mark it in, ends the same way, and its next trigger tries again. Waiting, a few
   * such runs filled every run slot of Decompile and nothing behind them moved: at 0 agents on 2026-11-20, and on 2026-11-21
   * with 4 runs allowed and 1 agent, 3 runs waited inside Write C for hours. Alex, 2026-11-22: "i thought that if agent limit
   * is 1 and 1 task is currently using the agent on a step, then the running task that gets blocked on needing an agent is
   * marked as needing an agent then stopped and moved back to the queue's end".
   */
  const endForWantOfAnAgent = (r: { readonly top: { readonly run: string; readonly workflow: string }; readonly workflow: string; readonly run: string; readonly step: string; readonly why: string }): Effect.Effect<never, string> =>
    Effect.flatMap(markedAsNeedingAnAgent(r.top, r.step, r.why), (marked) => {
      console.log(`[agents] ${r.workflow} run ${r.run} ended at ${r.step}: no agent was free (${r.why}); ${marked ? 'its task goes to the back of its queue, marked as needing one' : 'it has no task to mark, and its next trigger tries again'}`);
      return Effect.fail(NEEDS_AN_AGENT_STOOD_DOWN);
    });

  /**
   * THE RUN A CLAIM IS TAKEN FOR: the run itself, or, where a sub-workflow step that keeps its agent until its run ends
   * started it (`StepDeclaration.agentKeptUntilThisRunEnds`), the run of that step, whose end ends the claim (`endClaims`).
   * Where the run above cannot be read, the claim is the run's own, and that is said: it ends with the run, as before.
   */
  const claimHolder = (workflow: string, run: string): Effect.Effect<RunOf> =>
    pipe(
      records.parentOfRun(run),
      Effect.map((parent) => {
        const keeps = parent !== null && DECLARED.get(parent.workflow)?.steps().some((s) => s.name === parent.step && s.agentKeptUntilThisRunEnds === true) === true;
        return keeps ? { run: parent.run, workflow: parent.workflow } : { run, workflow };
      }),
      Effect.catchTag('StorageError', (e) => Effect.as(Effect.logError(`[agents] ${workflow} run ${run}: the run above it could not be read, so its agent claim is its own and ends with it: ${e.reason}`), { run, workflow })),
    );

  /**
   * A RUN CLAIMS ITS AGENTS AS IT STARTS, AND HOLDS THEM UNTIL IT ENDS. Alex, 2026-11-22: "i think we should think about a
   * workflow having a number of agents it claims. so a subworkflow write C claims one on decompiles agents so while that
   * task's own workflow is doing all these different things, some are agentic steps and deterministic steps but as that's
   * going on decompile is down one agent."
   *
   * A run of a workflow that claims agents (`agentsClaimedBy`) takes its claim at its first agent step, against the agents'
   * limit of the workflow at the top of its run (`topOf`): Write C's against Decompile's. Its steps before it (a Pick, a
   * Test with no agent) run with none, so a run at an agents' limit of 0 still finishes what needs no agent, and reaches its
   * agent step with its task named, to mark. From then it holds the claim through every step, agent and deterministic, and
   * through a handover or a restart, until it ends (`endClaims`). A workflow with no agent step of its own that declares
   * agents claims as it starts. Its agent steps never wait
   * for, or take, an agent of their own. A run resumed, or replayed by the engine, keeps the claim it holds; a run under a
   * run that holds one takes none. With no claim free it ends (`endForWantOfAnAgent`). Where the claim is taken, a mark on
   * its task as needing an agent has done its work and clears (`tasks.ts` `agentTaken`). A run that a sub-workflow step
   * keeping its agent started (`agentKeptUntilThisRunEnds`) takes the claim for the run of that step (`claimHolder`), which
   * holds it until it ends: that step's next call finds it held, and takes none.
   */
  const claimAgentsOrEnd = (workflow: string, run: string, step: string): Effect.Effect<void, string> => Effect.gen(function* () {
    const d = DECLARED.get(workflow);
    const agents = d === undefined ? 0 : agentsClaimedBy(d);
    if (agents === 0) return;
    // A read that fails takes no second claim: the run goes on as one that holds its own, and that is said.
    const held = yield* Effect.catchTag(deps.claims.claimHeldAtOrAbove(run), 'StorageError', (e) => Effect.as(Effect.logError(`[agents] ${workflow} run ${run}: whether it holds an agent claim could not be read, so it goes on as one that does: ${e.reason}`), true));
    if (held) return;
    const top = yield* Effect.orElseSucceed(topOf(workflow, run), () => ({ run, workflow }));
    const lock = CLAIMING.get(top.workflow) ?? Semaphore.makeUnsafe(1);
    CLAIMING.set(top.workflow, lock);
    const why = yield* lock.withPermits(1)(Effect.gen(function* () {
      const slot = yield* agentSlotNow(workflow, run);
      if (!slot.free) return slot.unavailable ?? slot.inUse ?? slot.why;
      const limit = slot.limit ?? null;
      const live = yield* Effect.orElseSucceed(runsOldestFirst([top.workflow]), () => [top.run]);
      const holder = yield* claimHolder(workflow, run);
      const taken = yield* Effect.catchTag(deps.claims.takeAgentClaim({ ...holder, top, agents, limit, liveTopRuns: live }), 'StorageError', (e) =>
        Effect.as(Effect.logError(`[agents] ${workflow} run ${run}: its agent claim could not be recorded, so it goes on unrecorded: ${e.reason}`), 'not recorded' as const));
      return taken === 'no room' ? agentsInUse(limit ?? agents) : null;
    }));
    if (why !== null) return yield* endForWantOfAnAgent({ top, workflow, run, step, why });
    const task = yield* taskOfTop(top);
    if (task !== null) yield* deps.tasks.agentTaken({ task, by: { workflow: top.workflow, run: top.run, step } });
  });

  /**
   * BEFORE EACH AGENT CALL, A RUN THAT HOLDS ITS CLAIM ENDS WHERE NO AGENT CAN BE HAD NOW: the spending limit holds, or its
   * top workflow's agents' limit was set to 0 (`AgentSlot` `unavailable`). The call before it finished; this one is not made,
   * and the run gives its task back as one that could claim none (`endForWantOfAnAgent`). Every agent merely claimed ends no
   * run, its own claim among them, and nor does a limit lowered to above 0: the claims held keep their agents to their ends.
   */
  const beforeAgentCall = (instance: { readonly workflow: { readonly _tag: string }; readonly executionId: string }, step: string): Effect.Effect<void, string> => Effect.gen(function* () {
    const workflow = instance.workflow._tag;
    const top = yield* Effect.orElseSucceed(topOf(workflow, instance.executionId), () => ({ run: instance.executionId, workflow }));
    const slot = yield* agentSlotNow(workflow, instance.executionId);
    if (!slot.free && slot.unavailable !== null) return yield* endForWantOfAnAgent({ top, workflow, run: instance.executionId, step, why: slot.unavailable });
  });

  /**
   * A RUN'S CLAIMS END WITH IT, whatever its outcome, and its top workflow's Picks are woken: a task they pass over as needing
   * an agent can be taken now. An interrupted run keeps them: it resumes, in this process or the next.
   */
  const endClaims = (run: string, exit: Exit.Exit<unknown, unknown>): Effect.Effect<void> => Effect.gen(function* () {
    if (!Exit.isSuccess(exit) && Cause.hasInterrupts(exit.cause)) return;
    const ended = yield* recorded('end its agent claims', deps.claims.endAgentClaims({ run, outcome: Exit.isSuccess(exit) ? 'success' : 'failure' }));
    for (const top of new Set((ended ?? []).map((c) => c.top.workflow))) deps.wakes.wakePicksOf(top, 'an agent claim ended');
  });

  /**
   * A RUN OF A WORKFLOW WITH A LIST WORKS ON ONE OF ITS TASKS: the item its Pick named, which every later step inherits. A
   * step naming another is the fault `markedAsNeedingAnAgent` guards against, caught where it is made: in tests it fails
   * the run; live, it is said once.
   */
  const checkItem = (workflow: string, run: string, step: string, item: string | null): Effect.Effect<void> => Effect.gen(function* () {
    const d = DECLARED.get(workflow);
    if (item === null || d === undefined || !hasAList(d)) return;
    const named = yield* Effect.orElseSucceed(records.subjectOfRun(run), () => null);
    if (named === null || named.toLowerCase() === item.toLowerCase()) return;
    const fault = `${workflow}: its step ${step} names ${item}, while its run works on ${named}: a run of a workflow with a list works on one of its tasks`;
    if (process.env.NODE_ENV === 'test') throw new Error(fault);
    if (!undeclaredSaid.has(fault)) {
      undeclaredSaid.add(fault);
      console.error(`[steps] ${fault}`);
    }
  });

  /** Checks the move to `step` against its workflow's graph: in tests an undeclared one fails the run; live, it is said once. */
  const checkEdge = (workflow: string, run: string, step: string): Effect.Effect<void> => Effect.gen(function* () {
    const graph = DECLARED.get(workflow)?.graph?.();
    if (graph === undefined) return;
    const read = yield* Effect.result(lastStepBefore(run));
    // With its last step unread, the move cannot be checked; it is said, and the step goes on.
    if (Result.isFailure(read)) return yield* Effect.logError(`[steps] ${workflow}: the move to ${step} was not checked: ${read.failure.reason}`);
    const last = read.success;
    if (edgeDeclared(graph, last, step)) return;
    // A sub-workflow step run again as its workflow ends, after its run above was suspended, takes its own open record up
    // again (`defineSubWorkflow`): that is no move. Read as one, every such resume of Decompile's Write C was said to be undeclared.
    if (last !== null && !last.failed && last.step === step && DECLARED.get(workflow)?.steps().some((s) => s.name === step && s.kind === 'sub-workflow') === true) return;
    const move = `${workflow}: ${last === null ? RUN_STARTS : `${last.step}${last.failed ? ' (failed)' : ''}`} to ${step}`;
    if (process.env.NODE_ENV === 'test') throw new Error(`a run took an edge its workflow does not declare: ${move}`);
    if (!undeclaredSaid.has(move)) {
      undeclaredSaid.add(move);
      console.error(`[steps] a run took an edge its workflow does not declare: ${move}`);
    }
  });

  /** Runs `execute` as this step of the workflow it is in, and writes its record. */
  const measured = <A, E, R2>(step: StepDeclaration, call: number | null, subject: string | null, subjectOf: ((a: A) => string | null) | undefined, reasonOf: ((a: A) => string | null) | undefined, mayWrite: ReadonlyArray<string> | undefined, execute: Effect.Effect<A, E, R2>, childRun: string | null = null) =>
    Effect.flatMap(WorkflowEngine.WorkflowInstance, (instance) => {
      // A call's running sum is by request; its final figures replace it. `settled` is what finished calls reported.
      const settled = noSpend();
      const running = new Map<string, StepSpend>();
      const spendNow = (): StepSpend => {
        const out = { ...settled };
        for (const r of running.values()) {
          out.fresh += r.fresh; out.cacheWrite += r.cacheWrite; out.cacheRead += r.cacheRead; out.output += r.output; out.requests += 1;
        }
        return out;
      };
      const usage = (message: string, model: string | null, u: ApiUsage) => {
        const was = running.get(message) ?? noSpend();
        running.set(message, {
          ...was,
          fresh: u.input_tokens ?? was.fresh,
          cacheRead: u.cache_read_input_tokens ?? was.cacheRead,
          cacheWrite: u.cache_creation_input_tokens ?? was.cacheWrite,
          output: u.output_tokens ?? was.output,
        });
        if (recordId !== null) recordNow('its spend so far', records.updateStepSpend({ id: recordId, spend: spendNow(), model }));
      };
      const report = (spent: Partial<StepSpend>) => {
        const requests = running.size;
        running.clear();
        for (const [k, v] of Object.entries(spent)) settled[k as keyof StepSpend] += v ?? 0;
        if (spent.requests === undefined) settled.requests += requests;
      };
      const toolInputs: string[] = [];
      let before: TreeHashes | null = null;
      let recordId: number | null = null;
      let meter = new StepMeter(null, (step.runs === 'agentic'), [], null);
      // Its model, where it runs on one: its own, or what its workflows above or the app set (`settings.ts`), in code alone.
      const model = step.runs === 'agentic' ? stepSetting({ declared: [...DECLARED.values()], app: deps.appSettings, stored: [] }, { workflow: instance.workflow._tag, step: step.name, name: 'model' }).value : null;
      return Effect.acquireUseRelease(
        Effect.flatMap(Effect.gen(function* () {
          yield* checkEdge(instance.workflow._tag, instance.executionId, step.name);
          yield* checkItem(instance.workflow._tag, instance.executionId, step.name, subject);
          // A sub-workflow step is run again when its workflow has ended: it takes its open record up again, and names the run it started.
          const id = yield* recorded('open its record', records.openStepRun({ workflow: instance.workflow._tag, run: instance.executionId, step: step.name, call, agent: (step.runs === 'agentic'), subject, version: versionOf(instance.workflow._tag).version, ...(childRun === null ? {} : { resume: true as const }) }));
          if (id !== null && childRun !== null) yield* recorded('name the run it started', records.setStepChild({ id, childRun }));
          const beat = (step.runs === 'agentic') && id !== null ? setInterval(() => recordNow('its heartbeat', records.beatStepRun(id)), AGENT_BEAT_MS) : null;
          recordId = id;
          meter = new StepMeter(id, (step.runs === 'agentic'), step.writes ?? [], null);
          meterOpened(meter);
          return { id, beat };
        }), (opened) => (mayWrite === undefined
          ? Effect.succeed(opened)
          : Effect.map(Effect.promise(async () => {
            const hashes = await stepFiles.treeHashes();
            if (opened.id !== null) await stepFiles.snapshotTree(stepFiles.snapshotOf(opened.id), hashes);
            return hashes;
          }), (hashes) => {
            before = hashes;
            return opened;
          }))),
        () => pipe(
          // An agent step with no model set on it or above it stands down before it takes an agent (`NO_MODEL_STOOD_DOWN`).
          (step.runs === 'agentic') && model === null ? Effect.andThen(Effect.logError(`[settings] ${instance.workflow._tag}: its agent step ${step.name} has no model set on it or on any workflow above it: set one with \`model\``), Effect.fail(NO_MODEL_STOOD_DOWN as never))
            : (step.runs === 'agentic') ? Effect.andThen(claimAgentsOrEnd(instance.workflow._tag, instance.executionId, step.name), Effect.andThen(beforeAgentCall(instance, step.name), execute)) : execute,
          // What it changed, on its record, and a change it named outside where it may write refuses the step.
          Effect.tap(() => Effect.suspend(() => {
            const earlier = before;
            if (earlier === null || mayWrite === undefined) return Effect.void;
            return Effect.flatMap(Effect.promise(() => stepFiles.treeHashes()), (after) => Effect.gen(function* () {
              const files = filesChanged(earlier, after, mayWrite, toolInputs);
              const snapshot = recordId === null ? null : stepFiles.snapshotOf(recordId);
              if (snapshot !== null) stepFiles.keepWhatItChanged(snapshot, files.attributed);
              if (recordId !== null) yield* recorded('the files it changed', records.recordStepFiles({ id: recordId, files: JSON.stringify({ ...files, snapshot }) }));
              // Refused here means undone here: a change that stayed would make the refusal decorative.
              if (snapshot !== null) stepFiles.undoFiles(snapshot, files.refused);
              return files.refused.length === 0 ? yield* Effect.void : yield* Effect.fail(`refused: it changed ${files.refused.join(', ')}, outside ${mayWrite.join(', ') || 'nothing it may write'}` as never);
            }));
          })),
          Effect.provideService(CurrentMeter, meter),
          Effect.provideService(deps.CurrentStepUsage, meter),
          (step.runs === 'agentic' && model !== null) ? Effect.provideService(AgentStep, { usage, report, model, touched: (inputs) => { toolInputs.push(...inputs); }, waiting: (why) => { if (recordId !== null) recordNow('say what it waits on', records.setStepWaiting({ id: recordId, waiting: why })); } }) : (e) => e,
        ) as Effect.Effect<A, E, Exclude<R2, AgentStep>>,
        ({ id, beat }, exit) => Effect.gen(function* () {
          if (beat !== null) clearInterval(beat);
          // An interrupted step is no move: the run does it again.
          if (Exit.isSuccess(exit) || !Cause.hasInterrupts(exit.cause)) lastStepRan.set(instance.executionId, { step: step.name, failed: !Exit.isSuccess(exit) });
          meterClosed(meter);
          if (id === null) return;
          const spend = spendNow();
          const used = meter.used();
          const named = Exit.isSuccess(exit) ? subjectOf?.(exit.value) ?? null : null;
          yield* checkItem(instance.workflow._tag, instance.executionId, step.name, named);
          // A batch that started no process and recorded no item had none to do; one that worked outside `eachItem` stays undeclared.
          const idleBatch = step.perItem === true && Exit.isSuccess(exit) && used.childCpuSeconds === 0 && used.compiles === 0;
          const scope: StepScope = meter.items > 0 ? 'functions' : step.shared === true ? 'shared' : idleBatch ? 'none due' : subjectOf !== undefined && Exit.isSuccess(exit) && named === null ? 'nothing' : 'undeclared';
          if (Exit.isSuccess(exit)) yield* recorded('close its record', records.closeStepRun({ id, outcome: 'success', reason: (reasonOf ?? standardReason)(exit.value), error: null, spend, subject: named, used, scope }));
          // A sub-workflow step whose run is suspended until its workflow ends is still in that step: its record stays open.
          else if (Cause.hasInterrupts(exit.cause) && childRun !== null && instance.suspended) yield* Effect.void;
          else if (Cause.hasInterrupts(exit.cause)) yield* recorded('close its record', records.closeStepRun({ id, outcome: 'interrupted', reason: 'interrupted', error: null, spend, subject: null, used, scope }));
          else yield* recorded('close its record', records.closeStepRun({ id, outcome: 'failure', reason: oneLine(describeFailure(Cause.squash(exit.cause))), error: describeFailure(Cause.squash(exit.cause)), spend, subject: null, used, scope }));
        }),
      );
    });

  /**
   * TAKES BACK WHAT THIS RUN'S AGENT STEP CHANGED, from that step's record: the one way a refused change leaves the tree. Run
   * it as a step of its own, then rebuild, or the tree still holds what was refused.
   */
  const undoAgentStep = (stepName: string): Effect.Effect<Undone, StorageError, WorkflowEngine.WorkflowInstance> =>
    Effect.flatMap(WorkflowEngine.WorkflowInstance, (instance) => Effect.map(records.stepFilesOf({ run: instance.executionId, step: stepName }), (record) => {
      if (record === null) return { restored: [], conflicts: [] };
      const { snapshot, attributed } = JSON.parse(record) as { readonly snapshot: string | null; readonly attributed?: ReadonlyArray<string> };
      return snapshot === null ? { restored: [], conflicts: [] } : stepFiles.undoFiles(snapshot, attributed ?? []);
    }));

  /**
   * A RUN PAST ITS WORKFLOW'S RUN LIMIT ENDS BEFORE IT TAKES ON MORE WORK, inside the step's activity. It fails with
   * `STOOD_DOWN`. At a run limit of 0 every run is past it, so each run already going ends this way.
   *
   *   A workflow its budget keeps going   before an agent step, and nowhere else: a run past its limit still picks and
   *   (`keptRunningByItsBudget`)           tests with no agent, so an item its test clears is finished at no cost, and its
   *                                        Pick ends its run where it finds nothing (`untilPicked`).
   *   Any other workflow                  before a Pick, before an agent step, and before the first step this process runs
   *                                        of it (a run the engine resumed after a restart): nothing else would end its run.
   *
   * A step between those goes on, so what an agent step just made is still checked and recorded.
   */
  const standDownIfSurplus = (step: { readonly agent: boolean; readonly picks: boolean }) => Effect.flatMap(WorkflowEngine.WorkflowInstance, (instance) =>
    // A run a sub-workflow step started is its top run's work: its steps stand down as that run's own would, by that
    // workflow's budget. Asked of its own, a step with no agent stood the run above down where that run's own never would.
    Effect.flatMap(Effect.orElseSucceed(topOf(instance.workflow._tag, instance.executionId), () => ({ run: instance.executionId, workflow: instance.workflow._tag })), (top) => Effect.flatMap(
      // IT ENDS WITH THE RUN ABOVE IT. Once that run has ended (failed, or stopped), no step of this one starts: its result
      // would be read by nothing. A read of the engine's records that fails stops no step.
      top.run === instance.executionId ? Effect.succeed(false) : Effect.orElseSucceed(Effect.map(runsOldestFirst([top.workflow]), (unfinished) => !unfinished.includes(top.run)), () => false),
      (aboveEnded) => {
        if (aboveEnded) {
          console.log(`[run limit] ${instance.workflow._tag} run ${instance.executionId} stood down: the ${top.workflow} run above it, ${top.run}, has ended`);
          return Effect.fail(ABOVE_ENDED);
        }
        const declared = DECLARED.get(top.workflow);
        const budgetKeepsIt = declared !== undefined && keptRunningByItsBudget(declared);
        if (!step.agent && (budgetKeepsIt || (!step.picks && lastStepRan.has(instance.executionId)))) return Effect.void;
        return Effect.flatMap(AgentBudgets, (budgets) => Effect.flatMap(budgets.standsDown(instance.workflow._tag, instance.executionId), (surplus) => {
          if (!surplus) return Effect.void;
          console.log(`[run limit] ${instance.workflow._tag} run ${instance.executionId} stood down: its workflow has more runs going than its run limit`);
          return Effect.fail(STOOD_DOWN);
        }));
      },
    )));

  /**
   * A RUN STARTS NO STEP IN A PROCESS HANDING ITS RUNS TO THE NEXT (`pick-wakes.ts` `releaseWaiting`): it suspends on a
   * durable clock, which the process that takes its shard next delivers, and that process replays it from its records and
   * runs the step. A step already running finishes where it is, an agent's call included. Left to the engine, the run was
   * abandoned without a reply, and the wake its sub-workflow step's workflow had sent it waited on that reply for ever: the
   * run's entity, and its shard, stayed in the old process until it was killed. Four runs of Decompile sat between steps so
   * for 13 minutes after the reload at 22:10 UTC on 2026-11-21 (`handover.test.ts`). The clock's name is this process's, so
   * a later handover at the same step suspends the run again. What it gives keeps the activity's name, which a workflow's
   * graph may name the step by.
   */
  const handedOverBeforeStep = <S extends Schema.Constraint, E extends Schema.Constraint, R2>(activity: Activity.Activity<S, E, R2>) => Object.assign(Effect.andThen(Effect.suspend(() => {
    if (!deps.wakes.handingOver()) return Effect.void;
    const self = deps.thisProcess();
    return Effect.flatMap(WorkflowEngine.WorkflowInstance, (instance) => Effect.andThen(
      Effect.sync(() => console.log(`[handover] ${instance.workflow._tag} run ${instance.executionId} suspended before ${activity.name}: the next process runs it`)),
      DurableClock.sleep({ name: `handed over by pid ${self.pid} started at ${self.startedAt}, before ${activity.name}`, duration: Duration.seconds(1), inMemoryThreshold: Duration.zero }),
    ));
  }), activity), { name: activity.name });

  /** One run of a workflow picks at a time: its choice is on its step record before the next reads what is taken. */
  const pickingOneAtATime = <A, E, R2>(workflow: string, pick: Effect.Effect<A, E, R2>): Effect.Effect<A, E, R2> => {
    const lock = PICKING.get(workflow) ?? Semaphore.makeUnsafe(1);
    PICKING.set(workflow, lock);
    return lock.withPermits(1)(pick);
  };

  /** Why a Pick waits, on its open record: its queued tasks, none of which it can claim now, and what wakes it. */
  const nothingToClaim = (workflow: string): Effect.Effect<string> => pipe(
    deps.tasks.taskSummaries({ workflow }),
    Effect.map((tasks) => {
      const queued = queueOrder(tasks);
      const needAnAgent = queued.filter((t) => deps.tasks.passedOverNow(t) !== null).length;
      return `${queued.length} queued${queued.length === 0 ? '' : ', none it can claim now'}${needAnAgent === 0 ? '' : `, ${needAnAgent} of them passed over as needing an agent or with nothing new since their last run`}`;
    }),
    Effect.catchTag('StorageError', (e) => Effect.succeed(`its tasks could not be read: ${e.reason}`)),
    Effect.map((queued) => `no task it can claim (${queued}); it waits for a task returned to its queue, a new item, an agent claim ending, a run ending or a limit change`),
  );

  /**
   * A PICK THAT FINDS NOTHING IT CAN CLAIM WAITS FOR AN EVENT THAT CAN CHANGE THAT (`pick-wakes.ts`), and never polls: one
   * open record, its `waiting` saying on what, and no new record while nothing changes. The run keeps its place in its
   * workflow's count, and its record starts again when it found an item, since the wait was no work. It ends with nothing
   * when its run is past the runs its run limit keeps (`runLimit`), or when no agent can be had and nothing in its queue
   * can be taken without one (`whyNoRunCanTakeWork`): kept waiting there, 4 Decompile runs held their run slots for 51
   * minutes on 2026-11-20 with each of its 751 queued tasks marked, and showed as running.
   */
  const untilPicked = <A, E, R2>(picked: (a: A) => boolean, pick: Effect.Effect<A, E, R2>) => Effect.gen(function* () {
    const instance = yield* WorkflowEngine.WorkflowInstance;
    const workflow = instance.workflow._tag;
    const budgets = yield* AgentBudgets;
    const meter = yield* CurrentMeter;
    const record = meter?.record ?? null;
    let waited = false;
    for (;;) {
      const wakes = deps.wakes.pickWakesSoFar(workflow);
      const began = performance.now();
      const found = yield* pickingOneAtATime(workflow, pick);
      if (waited) deps.wakes.countRePick(workflow, performance.now() - began);
      // With no agent to be had and nothing it can take, it ends rather than wait (`whyNoRunCanTakeWork`).
      const noWork = picked(found) ? null : yield* noWorkByInputsLastRead(workflow);
      if (noWork !== null) console.log(`[agents] ${workflow} run ${instance.executionId} ended at its Pick: ${noWork}`);
      if (picked(found) || noWork !== null || !(yield* budgets.waitsForWork(workflow, instance.executionId))) {
        if (picked(found)) deps.queueChanged(workflow);
        if (waited && record !== null) {
          yield* recorded('end its wait', records.setStepWaiting({ id: record, waiting: null }));
          yield* recorded('start its record again', records.restartStepRun(record));
        }
        return found;
      }
      if (record !== null) yield* recorded('say what it waits on', records.setStepWaiting({ id: record, waiting: yield* nothingToClaim(workflow) }));
      waited = true;
      if ((yield* deps.wakes.untilPickWoken({ workflow, after: wakes })) === 'released') return yield* Effect.fail(HANDED_OVER);
    }
  });

  /** A step: its declaration, and `run`, the only way to run it. */
  const defineStep = <A>(d: {
    readonly name: string;
    /** How it runs (`StepRuns`). */
    readonly runs: StepRuns;
    readonly description: string;
    /** `import.meta.path`, for its link. */
    readonly at: string;
    /** The agent's prompt file, for its link. */
    readonly prompt?: SourceRef;
    readonly success: Schema.Codec<A, unknown>;
    /** The item this step's result says the run works on; later steps inherit it. */
    readonly subject?: (a: A) => string | null;
    /** For an agent step with tools: the paths, from the project's root, it may change (`step-files.ts`). */
    readonly mayWrite?: ReadonlyArray<string>;
    /** A check decides whether the work passes (`StepKind`); absent, a plain step. */
    readonly kind?: 'check';
    /** Marks the no-agent test an item goes through first. Use `defineItemTest` where the step only tests. */
    readonly test?: true;
    /** Its work is shared across items (a whole-tree build): no item is charged, and a page says so. */
    readonly shared?: true;
    /** A batch: it works on several items, each in `eachItem`. */
    readonly perItem?: true;
    /** The paths, from the project's root, it writes: files changed there are counted to it. */
    readonly writes?: ReadonlyArray<string>;
    /**
     * Marks the step that picks the run's work, and says from its result whether it found any. It runs one pick of its
     * workflow at a time, and with nothing found it waits for an event that can change that (`pick-wakes.ts`), until it finds
     * some or its run is past those its budget keeps.
     */
    readonly picked?: (a: A) => boolean;
    /** Why it ended as it did, from its result, in a line: what its outcomes are counted by. `standardReason` where absent. */
    readonly reason?: (a: A) => string | null;
    /** How many days its records are kept, where not what its workflow keeps (`settings.ts`). */
    readonly retentionDays?: number;
    /** How many of its newest runs keep their records however old, where not what is set above it (`settings.ts`). */
    readonly keepAtLeastRuns?: number;
    /** For an agent step: the model it runs on, where not its workflow's (`settings.ts`). */
    readonly model?: string;
  }) => {
    if (d.model !== undefined && d.runs !== 'agentic') throw new Error(`${d.name} sets a model, and runs ${d.runs}: only an agent step runs on a model`);
    const writes = [...(d.mayWrite ?? []), ...(d.writes ?? [])];
    const declaration: StepDeclaration = {
      name: d.name, runs: d.runs, description: d.description, ...(d.kind === undefined ? {} : { kind: d.kind }), ...(d.test === undefined ? {} : { test: true }), ...(d.shared === undefined ? {} : { shared: true }), ...(d.perItem === undefined ? {} : { perItem: true }), ...(d.picked === undefined ? {} : { picks: true }), ...(d.subject === undefined ? {} : { namesItem: true }),
      ...(writes.length === 0 ? {} : { writes }),
      ...checkedSettings({ what: d.name, retentionDays: d.retentionDays, keepAtLeastRuns: d.keepAtLeastRuns, model: d.model }),
      source: d.prompt ?? { path: sourcePath(d.at), anchor: `'${d.name}'` },
    };
    const step = {
      ...declaration,
      run: <E, R2>(execute: Effect.Effect<A, E, R2>, options?: { readonly call?: number; readonly subject?: string }) =>
        handedOverBeforeStep(Activity.make({
          name: options?.call === undefined ? d.name : `${d.name} ${options.call}`,
          success: d.success,
          error: Schema.String,
          execute: pipe(
            standDownIfSurplus({ agent: d.runs === 'agentic', picks: d.picked !== undefined }),
            Effect.andThen(measured(declaration, options?.call ?? null, options?.subject ?? null, d.subject, d.reason, d.mayWrite, d.picked === undefined ? execute : untilPicked(d.picked, execute))),
            Effect.retry({ while: deps.isTransientFailure, times: 10, schedule: Schedule.spaced('3 seconds') }),
            Effect.mapError(describeFailure),
          ),
        })),
    };
    // Its code as loaded now, for its workflow's version (`versionOf`): its file, and an agent step's prompt file.
    STEP_CODE.set(step, [codeOf(d.at), ...(d.prompt === undefined ? [] : [codeOf(path.join(deps.sourceRoot, d.prompt.path))])]);
    return step;
  };

  /**
   * "CLEARED" MEANS OFF THE LIST, by construction: a pass counts only if the list the workflow shows and Pick takes from no
   * longer holds the item. One still on it is a fault, recorded and named, and its agent starts, told so.
   */
  const heldToItsList = <E, R2>(test: Effect.Effect<ItemTest, E, R2>, subject: string | null) => Effect.gen(function* () {
    const said = yield* test;
    if (said.result !== 'passes') return said;
    const instance = yield* WorkflowEngine.WorkflowInstance;
    const workflow = instance.workflow._tag;
    const item = subject ?? (yield* recorded('read its item', records.subjectOfRun(instance.executionId)));
    const pending = DECLARED.get(workflow)?.pending;
    if (item === null || pending === undefined) return said;
    // Only a workflow with a list comes here, and those run under what its list reads.
    const work = yield* Effect.exit(pending() as Effect.Effect<PendingWork, unknown>);
    if (!Exit.isSuccess(work) || !listOf(work.value).some((i) => i.toLowerCase() === item.toLowerCase())) return said;
    yield* recorded('a pass its list still holds', records.recordClearedButListed({ workflow, run: instance.executionId, item, said: said.detail }));
    return { result: 'cannot' as const, why: `its test passed (${said.detail}), and it is still on this workflow's list, so it has not cleared` };
  });

  /** The no-agent test step of a workflow, before its first agent step. */
  const defineItemTest = (d: { readonly description: string; readonly at: string }) => {
    const step = defineStep({ name: 'Test', runs: 'deterministic', test: true, description: d.description, at: d.at, prompt: { path: sourcePath(d.at), anchor: 'defineItemTest(' }, success: ItemTest });
    return { ...step, run: <E, R2>(test: Effect.Effect<ItemTest, E, R2>, options?: { readonly call?: number; readonly subject?: string }) => step.run(heldToItsList(test, options?.subject ?? null), options) };
  };

  /** The sub-workflows whose agent steps are being asked for now: a workflow that used itself as a step would ask for ever. */
  const askingForAgents = new Set<string>();

  /**
   * A SUB-WORKFLOW STEP: a workflow used as a step of another. Alex, 2026-11-19: "decompile is itself a workflow composed of
   * other workflows. the long term goal of Jive is to be workflows all the way down".
   *
   * Running it starts `workflow` as a run of its own on `payload` and waits for it: the engine suspends the run above until
   * it ends, across restarts, and then runs this step again, which reads the result. The step keeps ONE record in the
   * workflow above, open while its workflow runs and naming that run, so:
   *
   *   the page shows the run above in this step, and the workflow's own view shows its steps and what they cost;
   *   the workflow's steps work on the item the run above works on, with no code naming it (`StepRecords.openStepRun`);
   *   its agent claim counts against the agents' limit of the workflow at the top, and its steps stand down with its run (`topOf`).
   *
   * Its start is the step's, so no run limit of its own gates it: the run above is the one a limit lets start or not, and a
   * limit on a workflow used only as a step would fail the steps of runs already going.
   */
  const defineSubWorkflow = <P, A, R2>(d: {
    /** The workflow, as `defineWorkflow` gave it: define it above the workflow that uses it. */
    readonly workflow: { readonly _tag: string; readonly execute: (payload: P) => Effect.Effect<unknown, unknown, R2>; readonly executionId: (payload: P) => Effect.Effect<string> };
    /** Its name as a step, where the workflow above calls it something else. */
    readonly as?: string;
    /** `import.meta.path`, for its link where its workflow is not defined yet. */
    readonly at: string;
    readonly success: Schema.Codec<A, unknown>;
    /** How many days the records of this step and of every step under it are kept, where not this workflow's (`settings.ts`). */
    readonly retentionDays?: number;
    /** How many of its newest runs keep their records however old, where not what is set above it (`settings.ts`). */
    readonly keepAtLeastRuns?: number;
    /** The model every agent step under it runs on, where not this workflow's (`settings.ts`). */
    readonly model?: string;
    /** The agent its workflow's run claims is held by this run until it ends (`StepDeclaration.agentKeptUntilThisRunEnds`). */
    readonly agentKeptUntilThisRunEnds?: true;
  }) => {
    const child = d.workflow._tag;
    refuseSystem(child, 'no workflow of the app has it as a step');
    // What its workflow gave is what the step declares, or the step fails saying so: no result is taken on trust.
    const isDeclared = Schema.is(d.success);
    const given = (result: unknown): Effect.Effect<A, string> => (isDeclared(result) ? Effect.succeed(result) : Effect.fail(`${child} gave a result that is not what this step declares`));
    const name = d.as ?? child;
    const startAsAStep = (payload: P): Effect.Effect<unknown, unknown, R2> => ((STARTS_AS_A_STEP.get(child) ?? d.workflow.execute) as (payload: P) => Effect.Effect<unknown, unknown, R2>)(payload);
    /**
     * ITS WORKFLOW STARTED, AND WAITED FOR. In a process handing its runs to the next, the wait is cut: its workflow's run
     * has gone to the next process, which this one's engine can no longer reach, so the call is interrupted. Left to the
     * engine's activity, that interrupt was tried again 10 times and then failed the run above, while its workflow went on
     * in the next process with a result nothing would read: two runs of Decompile ended so on 2026-11-19, their agents
     * still writing. The run above is suspended instead, as it is whenever its workflow has not ended: the next process
     * resumes it when that workflow ends, this step runs again there and reads the result, and its record stays the one.
     */
    const startedAndWaitedFor = (payload: P): Effect.Effect<unknown, unknown, R2 | WorkflowEngine.WorkflowInstance> => pipe(
      startAsAStep(payload),
      Effect.sandbox,
      Effect.catch((cause) => Effect.flatMap(WorkflowEngine.WorkflowInstance, (instance) =>
        (Cause.hasInterruptsOnly(cause) && !instance.suspended && deps.wakes.handingOver() ? Workflow.suspend(instance) : Effect.failCause(cause)))),
    );
    const declaration: StepDeclaration = {
      name, runs: null, kind: 'sub-workflow', workflow: child,
      ...(d.agentKeptUntilThisRunEnds === true ? { agentKeptUntilThisRunEnds: true as const } : {}),
      ...checkedSettings({ what: name, retentionDays: d.retentionDays, keepAtLeastRuns: d.keepAtLeastRuns, model: d.model }),
      description: DECLARED.get(child)?.description ?? `Runs ${child}.`,
      source: DECLARED.get(child)?.source ?? { path: sourcePath(d.at), anchor: `'${child}'` },
      agentUnder: () => {
        if (askingForAgents.has(child)) return false;
        askingForAgents.add(child);
        try {
          return DECLARED.get(child)?.steps().some(stepUsesAnAgent) === true;
        } finally {
          askingForAgents.delete(child);
        }
      },
    };
    return {
      ...declaration,
      run: (payload: P, options?: { readonly call?: number }) =>
        handedOverBeforeStep(Activity.make({
          name: options?.call === undefined ? name : `${name} ${options.call}`,
          success: d.success,
          error: Schema.String,
          execute: pipe(
            standDownIfSurplus({ agent: false, picks: false }),
            Effect.andThen(Effect.flatMap(d.workflow.executionId(payload), (childRun) =>
              measured(declaration, options?.call ?? null, null, undefined, undefined, undefined, Effect.flatMap(startedAndWaitedFor(payload), given), childRun))),
            Effect.mapError(describeFailure),
          ),
        })),
    };
  };

  /**
   * A STEP THAT IS ANOTHER WORKFLOW, ON ITS OWN TRIGGER. Alex, 2026-11-21: "just one fucking workflow that has steps some
   * of which can be other workflows". A workflow whose steps are workflows that start themselves (on their queues, their
   * inputs, a timer) holds them as any workflow holds its steps: the project's top, and each part of it, is one. No run of
   * it starts them, so it has no runs of its own: its runs, agents and costs are theirs, added up (`isMadeOfWorkflows`).
   * Define `workflow` before the workflow that has it as a step.
   */
  const defineWorkflowStep = (workflow: string): StepDeclaration => {
    refuseSystem(workflow, 'no workflow of the app has it as a step');
    const d = DECLARED.get(workflow);
    if (d === undefined) throw new Error(`${workflow} is a step of a workflow defined before it: define ${workflow} first`);
    return { name: workflow, runs: null, kind: 'sub-workflow', workflow, runsOnItsOwnTrigger: true, description: d.description, source: d.source, agentUnder: () => d.steps().some(stepUsesAnAgent) };
  };

  /** A workflow and every workflow under it, through each step that is a workflow. */
  const withWorkflowsUnder = (name: string, seen: Set<string> = new Set()): ReadonlySet<string> => {
    if (seen.has(name)) return seen;
    seen.add(name);
    for (const s of DECLARED.get(name)?.steps() ?? []) if (s.workflow !== undefined) withWorkflowsUnder(s.workflow, seen);
    return seen;
  };

  /**
   * THE STEP GRAPH OF A WORKFLOW MADE OF WORKFLOWS, from what feeds what (`WorkflowDeclaration.fedBy`): a step follows each
   * of its fellow steps whose results become its tasks, at any depth under each; one none of them feeds is where work
   * enters it, and one that feeds none of them is where its work leaves. The feeds are declared once, on the workflow fed.
   */
  const graphOfFeeds = (steps: ReadonlyArray<string>): ReadonlyArray<StepEdge> => {
    const under = new Map(steps.map((s) => [s, withWorkflowsUnder(s)]));
    const feeds = (from: string, to: string) => from !== to && [...under.get(to)!].some((w) => (DECLARED.get(w)?.fedBy ?? []).some((f) => under.get(from)!.has(f)));
    const edges = steps.flatMap((to) => steps.filter((from) => feeds(from, to)).map((from): StepEdge => ({ from, to, when: `its results become ${to}'s tasks` })));
    return [
      ...steps.filter((s) => !edges.some((e) => e.to === s)).map((s): StepEdge => ({ from: RUN_STARTS, to: s, when: 'on its own trigger' })),
      ...edges,
      ...steps.filter((s) => !edges.some((e) => e.from === s)).map((s): StepEdge => ({ from: s, to: RUN_ENDS, when: 'what it finishes leaves here' })),
    ];
  };

  /** Every workflow defined so far, in the order defined. */
  const declaredWorkflows = (): ReadonlyArray<Declaration> => [...DECLARED.values()];

  /** Calls `listener` shortly after any run ends, when the engine has stored its end. */
  const onRunEnded = (listener: () => void): void => {
    RUN_ENDED.add(listener);
  };

  const runEnded = () => {
    for (const after of [1000, 5000]) {
      for (const listener of RUN_ENDED) setTimeout(listener, after);
    }
  };

  /** A workflow's tasks' inputs now (`WorkflowDeclaration.taskInputs`), recorded for every summary of its tasks; none for one that declares none. */
  const readTaskInputs = (workflow: string): Effect.Effect<ReadonlyMap<string, TaskInputs> | null, unknown, R> => Effect.gen(function* () {
    const d = DECLARED.get(workflow);
    if (d?.taskInputs === undefined) return null;
    const read = yield* d.taskInputs();
    const byItem = new Map([...read].map(([item, inputs]) => [item.toLowerCase(), inputs] as const));
    deps.tasks.recordTaskInputs(workflow, byItem);
    return byItem;
  });

  /** The step a Pick's notes are written by: every Pick is the step that reads its queue. */
  const pickedBy = (input: { readonly workflow: string; readonly run: string }) => ({ workflow: input.workflow, run: input.run, step: 'Pick' });

  /**
   * A WORKFLOW'S QUEUE AS ITS PICK TAKES IT: first in, first out (`tasks.ts` `queueOrder`), another run's tasks left out.
   * The Pick first reads what its tasks run on and settles its queue (`tasks.ts` `settleQueue`): a task a standard reason
   * holds for is blocked, and a blocked one whose reason lapsed is back in the queue.
   */
  const queueNow = (input: { readonly workflow: string; readonly run: string }): Effect.Effect<ReadonlyArray<TaskSummary>, unknown, R> => Effect.gen(function* () {
    yield* readTaskInputs(input.workflow);
    const queue = queueOrder(yield* deps.tasks.settleQueue({ workflow: input.workflow, excludingRun: input.run, by: pickedBy(input) }));
    // While no agent is free, a task marked as needing one is passed over (`whyNoAgentIsFree`).
    return (yield* whyNoAgentIsFree(input.workflow)) === null ? queue : queue.filter((t) => deps.tasks.passedOverNow(t) === null);
  });

  /**
   * WHY NO RUN OF A WORKFLOW CAN TAKE WORK NOW, none where one can: no agent can be had for it (`agentsUnavailable`), and
   * every task in its queue is one its Pick passes over meanwhile, marked as needing an agent or with nothing new since its
   * last run (`tasks.ts` `passedOverWithoutAnAgent`), or its queue is empty. Then a run would only hold a run slot and show
   * as running: its trigger starts none (`keep-running.ts` `planRunStarts`), and a Pick that found nothing ends its run
   * rather than wait (`untilPicked`). An agent to be had (a limit lifted, the spending limit no longer holding), a mark
   * cleared, new input or a new item lets runs start again. Only a workflow with a list and an agent step: one with no agent
   * step needs none. Read where it cannot be, it says nothing, and runs start and wait as before. Every agent merely in use
   * is not this: one frees when a run holding one ends, so runs start and do their work with no agent, a run that reaches
   * its agent step with none free gives its task back, and a Pick with nothing it can take waits for a claim to end.
   */
  const whyNoRunCanTakeWork = (workflow: string): Effect.Effect<string | null, never, R> => Effect.gen(function* () {
    // Its tasks' inputs, a read of every task's, are read again only where the inputs its last Pick read leave no work.
    if ((yield* noWorkByInputsLastRead(workflow)) === null) return null;
    yield* Effect.orElseSucceed(readTaskInputs(workflow), () => null);
    return yield* noWorkByInputsLastRead(workflow);
  });

  /** `whyNoRunCanTakeWork` by its tasks' inputs as its last Pick read them: what a Pick that just read them asks. */
  const noWorkByInputsLastRead = (workflow: string): Effect.Effect<string | null> => pipe(
    Effect.gen(function* () {
      const d = DECLARED.get(workflow);
      if (d === undefined || !keptRunningByItsBudget(d)) return null;
      const unavailable = yield* agentsUnavailable(workflow);
      if (unavailable === null) return null;
      const queued = queueOrder(yield* deps.tasks.taskSummaries({ workflow }));
      if (queued.some((t) => deps.tasks.passedOverNow(t) === null)) return null;
      return `no agent can be had (${unavailable}), and ${queued.length === 0 ? 'its queue is empty' : `each of its ${queued.length} queued tasks needs one or has nothing new since its last run`}`;
    }),
    Effect.orElseSucceed(() => null),
  );

  /**
   * A workflow: what it states about itself, then `Workflow.make`'s own name and options. `system` is the platform defining
   * one of its own (`system-workflows.ts`); an app's definition of one of those names is refused (`refuseSystem`).
   */
  const defineWorkflowAs = (system: boolean) => <Result = never>(d: {
    readonly description: string;
    /** `import.meta.path`, for its link. */
    readonly at: string;
    /** Its steps, in order; a function so they can be defined below it. */
    readonly steps: () => ReadonlyArray<StepDeclaration>;
    readonly pending?: () => Effect.Effect<PendingWork, unknown, R>;
    /** Every item it has a task for, done or not (`WorkflowDeclaration.items`), in place of `pending`. */
    readonly items?: () => Effect.Effect<ReadonlyArray<string>, unknown, R>;
    readonly picksQueueHead?: true;
  /**
   * The workflows whose results become its tasks: what `graphOfFeeds` draws between the steps of a workflow made of workflows. A workflow
   * used as a step of another needs none: it is drawn inside that one.
   */
  readonly fedBy?: ReadonlyArray<string>;
    /** The step that does its main work, for a workflow made of workflows (`WorkflowDeclaration.mainStep`). */
    readonly mainStep?: string;
    /** Its step graph: which step can follow which, and when. */
    readonly graph?: () => ReadonlyArray<StepEdge>;
    /** What it runs on: its trigger starts a run only when they changed (`runIfInputsChanged`). */
    readonly inputs?: WorkflowInputs<R>;
    /** What each of its tasks runs on (`WorkflowDeclaration.taskInputs`); its Pick reads its queue with them (`queueNow`). */
    readonly taskInputs?: () => Effect.Effect<ReadonlyMap<string, TaskInputs>, unknown, R>;
    /** How many days its runs' records are kept, for every step under it that sets none (`settings.ts`); 7 at the top where none is set. */
    readonly retentionDays?: number;
    /** How many of its newest runs keep their records however old, where not what is set above it (`settings.ts`). */
    readonly keepAtLeastRuns?: number;
    /** The model every agent step under it runs on, where the step sets none (`settings.ts`). */
    readonly model?: string;
    /** How many agents each of its runs claims, held to its end, where more than its agent step's one (`agentsClaimedBy`). */
    readonly agentsClaimed?: number;
  } & WorkflowItem<Result>): typeof Workflow.make =>
    ((name: string, options: Parameters<typeof Workflow.make>[1]) => {
      if (!system) refuseSystem(name, 'the app defines no workflow of its name');
      if (d.agentsClaimed !== undefined && !(Number.isInteger(d.agentsClaimed) && d.agentsClaimed >= 1)) throw new Error(`${name} claims ${d.agentsClaimed} agents: a workflow claims a whole number of them, 1 or more, or states none`);
      // A main step is one of a workflow made of workflows, whose steps (`defineWorkflowStep`) are defined before it, so read now.
      if (d.mainStep !== undefined && !(isMadeOfWorkflows(d) && d.steps().some((s) => s.name === d.mainStep))) throw new Error(`${name}'s main step ${d.mainStep} is not one of its steps, each a workflow on its own trigger`);
      // The one place a workflow's own types do not matter: every workflow passes through here the same way.
      const workflow: RunnableWorkflow = Workflow.make(name, options) as RunnableWorkflow;
      /**
       * EVERY START OF IT, WHATEVER CALLS IT (a timer, its inputs changing, its queue, a request), PASSES ITS RUN LIMIT: a new
       * run starts only while fewer of its runs are going than its limit. One already going, by the same execution id, is
       * joined as before. A start refused for the limit starts nothing: one that discards its run gets its id back, one that
       * waits for its result fails with `RunLimitReached`. Where the limit cannot be read, the run starts, and that is said.
       */
      const execute = workflow.execute.bind(workflow);
      let refusedSaidAt = 0;
      const startAllowed = (payload: object): Effect.Effect<{ readonly allowed: true } | { readonly allowed: false; readonly limit: number }> => Effect.gen(function* () {
        const limits = yield* deps.budgets.limitsOf(name);
        const limit = limits === null ? null : runLimitOf(d, limits);
        if (limit === null) return { allowed: true } as const;
        const going = (yield* deps.engine.unfinishedRuns()).filter((u) => u.workflow === name).map((u) => u.run);
        if (going.length < limit) return { allowed: true } as const;
        const id = yield* workflow.executionId(payload);
        return going.includes(id) ? { allowed: true } as const : { allowed: false, limit } as const;
      }).pipe(Effect.catchTag('StorageError', (e) => Effect.as(Effect.logError(`[run limit] ${name}: its limit could not be read, so the run starts: ${e.reason}`), { allowed: true } as const)));
      const gatedExecute: RunnableWorkflow['execute'] = (payload, startOptions) => Effect.flatMap(startAllowed(payload), (gate) => {
        if (gate.allowed) return startOptions === undefined ? execute(payload) : execute(payload, startOptions);
        const say = Date.now() - refusedSaidAt < REFUSED_SAID_EVERY_MS ? Effect.void : Effect.sync(() => { refusedSaidAt = Date.now(); console.log(`[run limit] ${name}: not started, its run limit of ${gate.limit} is reached`); });
        return Effect.andThen(say, startOptions?.discard === true ? workflow.executionId(payload) : Effect.fail(new RunLimitReached({ workflow: name, limit: gate.limit })));
      });
      WORKFLOW_CODE.set(name, codeOf(d.at));
      DECLARED.set(name, {
        name, description: d.description, steps: d.steps,
        ...(d.graph === undefined ? {} : { graph: d.graph }),
        source: { path: sourcePath(d.at), anchor: `'${name}'` },
        ...(d.pending === undefined ? {} : { pending: d.pending }),
        ...(d.items === undefined ? {} : { items: d.items }),
        ...(d.picksQueueHead === undefined ? {} : { picksQueueHead: d.picksQueueHead }),
        ...(d.fedBy === undefined ? {} : { fedBy: d.fedBy }),
        ...(d.mainStep === undefined ? {} : { mainStep: d.mainStep }),
        ...(d.inputs === undefined ? {} : { inputs: d.inputs }),
        ...(d.taskInputs === undefined ? {} : { taskInputs: d.taskInputs }),
        ...checkedSettings({ what: name, retentionDays: d.retentionDays, keepAtLeastRuns: d.keepAtLeastRuns, model: d.model }),
        item: d.item,
        finishedWord: d.item === null ? null : d.finishedWord,
        gate: d.item === null ? null : (d.gate ?? null),
        start: (run) => gatedExecute({ run }, { discard: true }),
        startOn: (payload, options) => Effect.asVoid(options.wait ? gatedExecute(payload) : gatedExecute(payload, { discard: true })),
        executionIdOf: (payload) => workflow.executionId(payload),
        ...(system ? { system: true as const } : {}),
        ...(d.agentsClaimed === undefined ? {} : { agentsClaimed: d.agentsClaimed }),
      });
      if (system) SYSTEM.add(name);
      const toLayer = workflow.toLayer.bind(workflow);
      // Its start as a step of another workflow, which no run limit of its own gates (`defineSubWorkflow`).
      STARTS_AS_A_STEP.set(name, execute as (payload: unknown) => Effect.Effect<unknown, unknown, unknown>);
      Object.assign(workflow, { execute: gatedExecute });
      // Read when a run starts or ends, once every workflow is declared: whether this one's tasks are its runs.
      const runsAreTasks = (): boolean => { const me = DECLARED.get(name); return me !== undefined && tasksAreRuns(me, [...DECLARED.values()]); };
      // A run claims at its first agent step (`measured`); one with no agent step of its own that declares agents claims as it starts.
      const claimsAsItStarts = (): boolean => { const me = DECLARED.get(name); return me !== undefined && agentsClaimedBy(me) > 0 && !me.steps().some((s) => s.runs === 'agentic'); };
      // Every run of every workflow ends here: its items' outcomes are recorded, and the next run can start at once. A
      // workflow whose tasks are its runs gets its run's task as the run starts, and its outcome as it ends. A run of one
      // that claims agents takes its claim at its first agent step, or here where it has none, and ends it as it ends
      // (`claimAgentsOrEnd`, `endClaims`).
      return Object.assign(workflow, {
        toLayer: (execute: WorkflowBody) =>
          toLayer((payload, executionId) => Effect.andThen(runsAreTasks() ? Effect.tap(deps.tasks.runStarted({ workflow: name, run: executionId }), () => Effect.sync(() => deps.queueChanged(name))) : Effect.void, Effect.onExit(Effect.andThen(claimsAsItStarts() ? claimAgentsOrEnd(name, executionId, name) : Effect.void, Effect.suspend(() => execute(payload, executionId))), (exit) => Effect.flatMap(
            // ITS TASK'S INPUTS AS THE RUN LEFT THEM go on its outcome: a run that changed what it ran on (a Test's trials)
            // left nothing new for the next. Taken when it picked, 490 Tests ran on 107 functions in 41 minutes (2026-11-14).
            !Exit.isSuccess(exit) && Cause.hasInterrupts(exit.cause) || d.item === null ? Effect.succeed(null) : Effect.orElseSucceed(readTaskInputs(name), () => null),
            (leftWith) => Effect.gen(function* () {
            const interrupted = !Exit.isSuccess(exit) && Cause.hasInterrupts(exit.cause);
            const me = DECLARED.get(name);
            // Its own claim, or one a sub-workflow step of it took for it (`agentKeptUntilThisRunEnds`), ends with it.
            if (me !== undefined && (agentsClaimedBy(me) > 0 || me.steps().some((s) => s.agentKeptUntilThisRunEnds === true))) yield* endClaims(executionId, exit);
            const runItem = yield* recorded('read its item', records.subjectOfRun(executionId));
            const inputsLeft = (subject: string | null): string | null => {
              const item = subject ?? runItem;
              return item === null ? null : leftWith?.get(item.toLowerCase())?.fingerprint ?? null;
            };
            if (!interrupted && d.item !== null) {
              if (Exit.isSuccess(exit)) {
                for (const o of d.outcomes(exit.value as Result)) yield* deps.tasks.appendOutcome({ workflow: name, run: executionId, subject: o.subject ?? null, outcome: o.outcome, finished: o.finished || o.outcome === CLEARED_BY_TEST, inputs: inputsLeft(o.subject ?? null), blocked: o.blocked ?? null });
              } else {
                // With its cause, as its step's record has it: a bare "failed" sent whoever read it to the records for why.
                const failure = Cause.squash(exit.cause);
                const outcome = isStoodDown(failure) ? 'stood down' : `failed: ${startAndEnd(describeFailure(failure), { cap: 1000, end: 400, what: 'the failure' })}`;
                yield* deps.tasks.appendOutcome({ workflow: name, run: executionId, subject: null, outcome, finished: false, inputs: inputsLeft(null), blocked: null });
              }
            }
            // A RUN'S OWN TASK: done when it succeeds; blocked when it fails or stands down, with why in words the page
            // counts by (the step it failed at, or the stand-down's reason), the failure itself on the outcome note.
            if (!interrupted && runsAreTasks()) {
              const failure = Exit.isSuccess(exit) ? null : Cause.squash(exit.cause);
              const stoodDown = failure !== null && isStoodDown(failure);
              yield* deps.tasks.appendOutcome({
                workflow: name, run: executionId, subject: executionId, finished: failure === null, inputs: null,
                outcome: failure === null ? 'succeeded' : stoodDown ? STOOD_DOWN_OUTCOME : `failed: ${startAndEnd(describeFailure(failure), { cap: 1000, end: 400, what: 'the failure' })}`,
                blocked: failure === null ? null : stoodDown ? String(failure) : `failed at ${lastStepRan.get(executionId)?.step ?? 'its first step'}`,
              });
            }
            // What it ran on gave this result, which stands until its inputs change. Only a run its trigger started on its
            // inputs has a record to end.
            if (d.inputs !== undefined) {
              yield* Effect.catchTag(deps.inputs.recordEnd({
                run: executionId,
                outcome: Exit.isSuccess(exit) ? 'success' : Cause.hasInterrupts(exit.cause) ? 'interrupted' : 'failure',
                result: Exit.isSuccess(exit) ? JSON.stringify(exit.value) ?? null : null,
              }), 'StorageError', (e) => Effect.logError(`[inputs] ${name} run ${executionId}: its end could not be recorded: ${e.reason}`));
            }
            lastStepRan.delete(executionId);
            TOPS.delete(executionId);
            runEnded();
            // Its claim and its item are free now for its workflow's other runs, once the engine has stored its end. Only its
            // own: about 25 short runs end a minute, and waking every Pick on each re-read every task twice each time.
            setTimeout(() => deps.wakes.wakePicksOf(name, 'one of its runs ended'), 1000);
          }))))),
      });
    }) as typeof Workflow.make;
  const defineWorkflow = defineWorkflowAs(false);

  /**
   * RUNS A WORKFLOW ON `payload` ONLY WHEN ITS INPUTS CHANGED since its last successful run: it reads their fingerprint, and
   * when it is that run's, the result that run stored stands and nothing starts. Otherwise the run starts, recorded with the
   * fingerprint it ran on before it starts, so its end finds the record. A workflow that declares no inputs runs each time.
   * `wait` waits for the run to end.
   */
  const runIfInputsChanged = (r: { readonly workflow: string; readonly payload: object; readonly wait: boolean }): Effect.Effect<'started' | 'unchanged', unknown, R | WorkflowEngine.WorkflowEngine> =>
    Effect.gen(function* () {
      const d = DECLARED.get(r.workflow);
      if (d === undefined) return yield* Effect.fail(`no workflow ${r.workflow} is declared`);
      if (d.inputs !== undefined) {
        const inputs = yield* d.inputs.read();
        const last = yield* deps.inputs.lastSuccess(r.workflow);
        if (last !== null && last.inputs === inputs) return 'unchanged' as const;
        const run = yield* d.executionIdOf(r.payload);
        yield* deps.inputs.recordStart({ workflow: r.workflow, inputs, run });
      }
      yield* d.startOn(r.payload, { wait: r.wait });
      return 'started' as const;
    });

  /** The items a workflow's other unfinished runs are on, lower case, so a budget above 1 never puts two agents on one. */
  const itemsOfOtherRuns = (workflow: string, run: string): Effect.Effect<ReadonlySet<string>, StorageError> =>
    Effect.flatMap(runningRunIds(workflow), (runs) => Effect.map(Effect.forEach(runs.filter((r) => r !== run), (r) => records.subjectOfRun(r)), (subjects) =>
      new Set(subjects.flatMap((subject) => (subject === null ? [] : [subject.toLowerCase()])))));

  /**
   * The candidates of this run's Pick in the order it takes them (`tasks.ts` `inPickOrder`), its queue settled first as
   * `queueNow` settles it: none blocked, another run's left out. `fromItem` builds a candidate for a task a step or a person
   * returned to the queue that the candidates do not hold.
   */
  const pickOrder = <C>(input: { readonly workflow: string; readonly run: string; readonly candidates: ReadonlyArray<C>; readonly subjectOf: (c: C) => string; readonly fromItem?: (item: string) => C | null }): Effect.Effect<ReadonlyArray<C>, StorageError> =>
    Effect.map(Effect.all({ tasks: deps.tasks.settleQueue({ workflow: input.workflow, excludingRun: input.run, by: pickedBy(input) }), noAgentFree: whyNoAgentIsFree(input.workflow) }), ({ tasks, noAgentFree }) =>
      inPickOrder({
        candidates: input.candidates, subjectOf: input.subjectOf, tasks, ...(input.fromItem === undefined ? {} : { fromItem: input.fromItem }),
        // While no agent is free, a task marked as needing one is passed over (`whyNoAgentIsFree`).
        ...(noAgentFree === null ? {} : { alsoLeaveOut: new Set(tasks.filter((t) => deps.tasks.passedOverNow(t) !== null).map((t) => t.ref.item)) }),
      }));

  /**
   * A workflow of one code step, run each turn of its trigger: `run` waits for the run to finish (a heavy one, in line with
   * the other heavy jobs), `start` leaves it to the engine.
   */
  const oneStepWorkflowAs = (system: boolean) => <A, E, R2>(
    // One step of the project's code: no agent, and no single item. `reason` is what its record says it did (`defineStep`).
    states: { readonly description: string; readonly stepDescription: string; readonly at: string; readonly writes?: ReadonlyArray<string>; readonly inputs?: WorkflowInputs<R>; readonly reason?: (a: A) => string | null },
    name: string, step: string, success: Schema.Codec<A, unknown>, execute: Effect.Effect<A, E, R2>,
  ) => {
    const theStep = defineStep({ name: step, runs: 'deterministic', shared: true, description: states.stepDescription, at: states.at, success, ...(states.writes === undefined ? {} : { writes: states.writes }), ...(states.reason === undefined ? {} : { reason: states.reason }) });
    const workflow = defineWorkflowAs(system)({ description: states.description, at: states.at, steps: () => [theStep], item: null, ...(states.inputs === undefined ? {} : { inputs: states.inputs }),
      graph: () => [{ from: RUN_STARTS, to: step, when: 'each turn' }, { from: step, to: RUN_ENDS, when: 'always' }] })(name, {
      payload: { turn: Schema.Number },
      idempotencyKey: ({ turn }) => String(turn),
      success,
      error: Schema.String,
    });
    return {
      name, step, workflow, layer: workflow.toLayer(() => theStep.run(execute)),
      // Each turn of its trigger starts a run only when its inputs changed, where it declares them (`runIfInputsChanged`).
      run: (turn: number) => Effect.asVoid(runIfInputsChanged({ workflow: name, payload: { turn }, wait: true })),
      start: (turn: number) => Effect.asVoid(runIfInputsChanged({ workflow: name, payload: { turn }, wait: false })),
    };
  };
  const oneStepWorkflow = oneStepWorkflowAs(false);

  return {
    defineStep, defineItemTest, defineSubWorkflow, defineWorkflowStep, graphOfFeeds, defineWorkflow, oneStepWorkflow, declaredWorkflows, onRunEnded,
    eachItem, undoAgentStep, AgentBudgets, pickingOneAtATime, pickOrder, itemsOfOtherRuns,
    runsOldestFirst, runningRunIds, runningRuns, sourcePath, runIfInputsChanged, queueNow, readTaskInputs, whyNoAgentIsFree, whyNoRunCanTakeWork, versionOf, agentClaimsNow,
    /** The platform's own one-step workflows are defined by this (`system-workflows.ts`); `createWorkflowPlatform` keeps it from the app. */
    oneStepSystemWorkflow: oneStepWorkflowAs(true),
  };
};

/** The definer as an app has it: every way to define its own workflows, none to define the platform's. */
export type Steps<R> = Omit<ReturnType<typeof makeSteps<R>>, 'oneStepSystemWorkflow'>;
