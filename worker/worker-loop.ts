/**
 * THE WORKER LOOP: what every machine that works on an organization's workflows runs, whether a droplet the launcher starts
 * or a person's laptop. It takes a step when the organization has one for it, runs the step with its workflow's code at
 * the version the organization runs, reports how the step ended, and otherwise waits on one live query of the
 * organization until its answer shows a task the machine could take. Nothing is asked on a timer while it waits.
 *
 * What differs between machines is only its input (`WorkerMachine`): how it signs in and renews (`signIn`), which live
 * query it watches (`watch`), which workflows it accepts and where their code comes from (`code`), what else its runs are
 * given, such as its model accounts (`options`), and when it stops (`stop`).
 */
import { Array as Arr, Clock, Duration, Effect, Option, pipe, Predicate, Result } from "effect";
import { computeResourcesOf } from "../src/graph";
import type { AnyWorkflow } from "../src/definition/workflow";
import { isPackageSpec } from "../src/package-spec";
import { findWorkflow } from "./find-workflow";
import { type PlatformCallFailed, type WorkflowBudgets, WorkflowPlatformClient } from "./platform-client";
import { type ServicesOfWorkflows, type WorkerOptions, type WorkerServices, type WorkResult, workOnce } from "./worker";

/** The organization's worker functions as one session calls them. */
type WorkerClient = typeof WorkflowPlatformClient.Service;

/** A step a machine offers to take, as it names it to `take` and to its live query. */
export interface OfferedStep {
  readonly workflow: string;
  readonly step: string;
}

/** When a session must be renewed, and when it ends; both in milliseconds since the epoch. */
export interface SessionSchedule {
  readonly renewAt: number;
  readonly endsAt: number;
}

/** How a machine signs in to its organization and renews its session. */
export interface IWorkerSignIn<Session> {
  /** The session the machine starts with. */
  readonly first: Session;
  /** When `session` must be renewed and when it ends; none for one the machine never renews itself, such as a laptop's, which jive-daemon keeps. */
  deadlineOf(session: Session): Option.Option<SessionSchedule>;
  /** A session that ends later; none when the organization refuses, and the machine then stops. */
  renew(session: Session): Effect.fn.Return<Option.Option<Session>, PlatformCallFailed>;
  /** The organization's worker functions, called with `session`. The loop makes one client per session, never one per take. */
  platformWith(session: Session): WorkerClient;
}

/** What an answer of the live query says the machine should do: stop, ask `take`, or go on waiting. */
export type Reading = "stop" | "take" | "wait";

/** What the machine offers now, which its live query watches: the steps of the code it has loaded, and their versions. */
export interface Offered {
  /** The steps it takes; none when it takes every step of its workflows. */
  readonly maybeSteps: Option.Option<ReadonlyArray<OfferedStep>>;
  /** Each workflow it serves with the version of its package it runs; none where the machine reports none. */
  readonly maybePackageVersions: Option.Option<Readonly<Record<string, string>>>;
}

/** The one live query a machine waits on. */
export interface IWorkWatch<Session, Answer> {
  /**
   * The query's first answer that differs from `maybeSkipped`, or none once the clock reaches `until` (milliseconds since
   * the epoch; infinite when nothing bounds the wait). Answers arrive as the organization's data changes: nothing is asked
   * on a timer.
   */
  nextAnswer(input: {
    readonly session: Session;
    readonly offered: Offered;
    readonly maybeSkipped: Option.Option<Answer>;
    readonly until: number;
  }): Effect.fn.Return<Option.Option<Answer>, PlatformCallFailed>;
  /** What `answer` says the machine should do. Pure. */
  read(answer: Answer): Reading;
}

/** The accepted workflows' code as one turn runs it, and what the turn reports of it. */
export interface LoadedCode<Workflows extends ReadonlyArray<AnyWorkflow>> extends Offered {
  readonly workflows: Workflows;
  /** The budgets this turn read to learn the versions, which its take uses instead of reading them again; none when it read none. */
  readonly maybeBudgets: Option.Option<Option.Option<WorkflowBudgets>>;
}

/** Where the code of the workflows a machine accepts comes from. */
export interface IWorkflowCode<Workflows extends ReadonlyArray<AnyWorkflow>> {
  /** The code for the turn about to take a step, at the version the organization runs now, asking `platform` what it must. */
  current(platform: WorkerClient): Effect.fn.Return<LoadedCode<Workflows>, PlatformCallFailed>;
}

/**
 * When a machine stops, besides its watch answering `stop` and its session not being renewed. `idle` is what it does once
 * a take finds nothing: `First`, stop then, as a droplet started for the tasks waiting when it started does; `After`, stop
 * once it has waited `ms` since its last task (`keepWarm` of `idle`); `Never`, wait for as long as it runs (`keepWarm` of
 * `always`, a laptop). `onFailedTurn` is what a turn that fails (the organization unreachable even after `take`'s retries)
 * does: `stop` the machine, so its launcher replaces it, or `retry` after a wait, as a laptop does. A turn that fails because the
 * machine lacks a service a step it offers uses (`WorkerLacksService`) stops it either way.
 */
export interface StopWhen {
  readonly idle: { readonly _tag: "First" } | { readonly _tag: "After"; readonly ms: number } | { readonly _tag: "Never" };
  readonly onFailedTurn: "stop" | "retry";
}

/** What one machine brings to the worker loop. */
export interface WorkerMachine<Session, Answer, Workflows extends ReadonlyArray<AnyWorkflow>> {
  readonly signIn: IWorkerSignIn<Session>;
  readonly watch: IWorkWatch<Session, Answer>;
  readonly code: IWorkflowCode<Workflows>;
  /** What the runs of one session are given besides the code: the worker's name, its lease, its model offers, its files. */
  readonly options: (session: Session) => Omit<WorkerOptions<Workflows>, "workflows" | "maybeSteps">;
  readonly stop: StopWhen;
  /** How often `take` is asked again while an answer still shows a task it gave nothing for (`WARM_RETAKE_AFTER_MS`). */
  readonly retakeAfterMs: number;
}

/** How long the loop waits after a renewal, a watch or a turn failed before it tries again: no faster than a launcher's own turn. */
const RETRY_AFTER_FAILURE = Duration.seconds(30);

/** What a wait ended with: the machine stops, or it asks `take` again, after the answer that showed a task when there was one. */
type Waited<Answer> = { readonly _tag: "Stop" } | { readonly _tag: "Take"; readonly maybeAnswer: Option.Option<Answer> };

/** Logs a run as it ends: its run, step, task and how it ended. */
export const logRun = (result: Extract<WorkResult, { readonly _tag: "Ran" }>) =>
  Effect.log(`run ${result.taken.run}: step ${result.taken.step} of task ${result.taken.task.id} ${result.outcome}`);

/**
 * The client one turn takes with: the budgets the turn already read answer its take's budget check, and its take reports
 * the versions of the code loaded. The same client when the turn read nothing and reports no versions.
 */
const clientForTurn = (client: WorkerClient, loaded: Offered & Pick<LoadedCode<ReadonlyArray<AnyWorkflow>>, "maybeBudgets">): WorkerClient => {
  const { maybeBudgets, maybePackageVersions } = loaded;
  if (Option.isNone(maybeBudgets) && Option.isNone(maybePackageVersions)) return client;
  return {
    *budgets() {
      if (Option.isSome(maybeBudgets)) return maybeBudgets.value;
      return yield* client.budgets();
    },
    *takeNext(input) {
      return yield* client.takeNext(Option.match(maybePackageVersions, { onNone: () => input, onSome: (packageVersions) => ({ ...input, packageVersions }) }));
    },
    complete: (input) => client.complete(input),
    fail: (input) => client.fail(input),
    heartbeat: (input) => client.heartbeat(input),
    heartbeatTarget: () => client.heartbeatTarget(),
    findTasks: (input) => client.findTasks(input),
    commentCalls: () => client.commentCalls(),
    resourceCalls: () => client.resourceCalls(),
  };
};

/**
 * Works as `machine` says until it should stop (see `StopWhen`), logs each run as it ends, and returns how many it ran. It
 * keeps nothing per run: a machine may run for as long as its workflow does. What reaches the organization carries the
 * session's token, so the organization's client is made once per session.
 */
export const workAsMachine = function* <Session, Answer, const Workflows extends ReadonlyArray<AnyWorkflow>>(
  machine: WorkerMachine<Session, Answer, Workflows>,
): Effect.fn.Return<number, unknown, Exclude<WorkerServices<ServicesOfWorkflows<Workflows>>, WorkflowPlatformClient>> {
  const { signIn, watch, code, stop } = machine;
  let runs = 0;
  let session = signIn.first;
  let platform = signIn.platformWith(session);
  let lastWorkAt = yield* Clock.currentTimeMillis;
  let maybeTried = Option.none<Answer>();
  let offered: Offered = { maybeSteps: Option.none(), maybePackageVersions: Option.none() };

  /**
   * Waits for an answer that shows a task, other than the one already tried, or for the clock to call for a renewal or
   * the end of the wait. While the answer last tried still shows a task, `take` is asked again every `retakeAfterMs`: it
   * may have refused for what the answer doesn't show (no model free, the spending hold, an in-progress limit per value).
   */
  const waitForWork = function* (): Effect.fn.Return<Waited<Answer>, never> {
    let maybeSkipped = maybeTried;
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      const maybeIdleEnd = stop.idle._tag === "After" ? Option.some(lastWorkAt + stop.idle.ms) : Option.none<number>();
      if (Option.exists(maybeIdleEnd, (end) => now >= end)) return { _tag: "Stop" };
      const maybeRenewAt = Option.map(signIn.deadlineOf(session), ({ renewAt }) => renewAt);
      if (Option.exists(maybeRenewAt, (renewAt) => now >= renewAt)) return { _tag: "Take", maybeAnswer: Option.none() };
      const maybeShowing = Option.filter(maybeSkipped, (answer) => watch.read(answer) === "take");
      const until = Math.min(
        ...Option.toArray(maybeRenewAt),
        ...Option.toArray(maybeIdleEnd),
        ...Option.toArray(Option.map(maybeShowing, () => now + machine.retakeAfterMs)),
      );
      const watched = yield* Effect.result(Effect.gen(() => watch.nextAnswer({ session, offered, maybeSkipped, until })));
      if (Result.isFailure(watched)) {
        yield* Effect.logWarning(`could not watch for tasks: ${watched.failure.message}`);
        yield* Effect.sleep(RETRY_AFTER_FAILURE);
        continue;
      }
      if (Option.isNone(watched.success)) {
        if (Option.isSome(maybeShowing) && (yield* Clock.currentTimeMillis) >= now + machine.retakeAfterMs) return { _tag: "Take", maybeAnswer: maybeShowing };
        continue;
      }
      const answer = watched.success.value;
      const reading = watch.read(answer);
      if (reading === "stop") return { _tag: "Stop" };
      if (reading === "take") return { _tag: "Take", maybeAnswer: Option.some(answer) };
      maybeSkipped = Option.some(answer);
    }
  };

  /** One turn: the code at the version the organization runs now, then one take, and the step it gave run and reported. */
  const turn = function* () {
    const loaded = yield* code.current(platform);
    offered = { maybeSteps: loaded.maybeSteps, maybePackageVersions: loaded.maybePackageVersions };
    return yield* pipe(
      Effect.gen(() => workOnce({ ...machine.options(session), workflows: loaded.workflows, maybeSteps: loaded.maybeSteps })),
      Effect.provideService(WorkflowPlatformClient, clientForTurn(platform, loaded)),
    );
  };

  while (true) {
    const now = yield* Clock.currentTimeMillis;
    const maybeDeadline = signIn.deadlineOf(session);
    if (Option.exists(maybeDeadline, ({ renewAt }) => now >= renewAt)) {
      const renewed = yield* Effect.result(Effect.gen(() => signIn.renew(session)));
      if (Result.isFailure(renewed)) {
        if (Option.exists(maybeDeadline, ({ endsAt }) => now >= endsAt)) return runs;
        yield* Effect.logWarning(`could not renew the machine's session: ${renewed.failure.message}`);
        yield* Effect.sleep(RETRY_AFTER_FAILURE);
        continue;
      }
      if (Option.isNone(renewed.success)) {
        yield* Effect.log("the machine's session was refused renewal, so it stops");
        return runs;
      }
      session = renewed.success.value;
      platform = signIn.platformWith(session);
    }
    const attempt = yield* Effect.result(Effect.gen(turn));
    if (Result.isFailure(attempt)) {
      // A machine without a service its step uses lacks it on every turn: trying again would only fail again.
      if (stop.onFailedTurn === "stop" || Predicate.isTagged(attempt.failure, "WorkerLacksService")) return yield* Effect.fail(attempt.failure);
      yield* Effect.logWarning(`could not take a turn, so it tries again in ${Duration.format(RETRY_AFTER_FAILURE)}: ${String(attempt.failure)}`);
      yield* Effect.sleep(RETRY_AFTER_FAILURE);
      continue;
    }
    const result = attempt.success;
    if (result._tag === "Ran") {
      runs += 1;
      yield* logRun(result);
      lastWorkAt = yield* Clock.currentTimeMillis;
      maybeTried = Option.none();
      continue;
    }
    if (stop.idle._tag === "First") return runs;
    const waited = yield* waitForWork();
    if (waited._tag === "Stop") return runs;
    // An answer that showed a task this `take` couldn't have is skipped from now on, until the next one differs.
    maybeTried = Option.orElse(waited.maybeAnswer, () => maybeTried);
  }
};

/** Code that is already loaded, for every turn: a droplet's, whose launcher installed the version the organization runs. */
export const fixedCode = <const Workflows extends ReadonlyArray<AnyWorkflow>>(input: {
  readonly workflows: Workflows;
  readonly maybeSteps: Option.Option<ReadonlyArray<OfferedStep>>;
}): IWorkflowCode<Workflows> => ({
  *current() {
    return { ...input, maybePackageVersions: Option.none(), maybeBudgets: Option.none() };
  },
});

/**
 * The steps a long-lived machine takes of a workflow: every step but those on a compute resource, which the organization's
 * launcher runs on machines of their own. Pure.
 */
export const longLivedStepsOf = (workflow: AnyWorkflow): ReadonlyArray<OfferedStep> => {
  const onCompute = new Set(computeResourcesOf(workflow.graph).flatMap((resource) => resource.steps));
  return Object.keys(workflow.runnableSteps)
    .filter((step) => !onCompute.has(step))
    .map((step) => ({ workflow: workflow.name, step }));
};

/** The npm package a workflow was registered from: its name and version. */
export interface RegisteredPackage {
  readonly name: string;
  readonly version: string;
}

/** How a machine gets the exports of a workflow package's workflows module (`<name>/workflows`) at one version. */
export type ImportPackage = (registered: RegisteredPackage) => Effect.Effect<Readonly<Record<string, unknown>>, string>;

/**
 * The code of the workflows `accepted` names, at the version each is registered with now: read each turn from the
 * organization's `budgets`, which the turn's take then uses too, and loaded with `importPackage` once per version. A
 * workflow the organization hasn't installed, that was registered from no package, or whose code couldn't be loaded at
 * that version is left out of the turn, with why logged each time it changes, and is tried again on the next turn. Only
 * workflows `accepted` names are ever loaded or offered, whatever else the organization runs. Its take reports each
 * version, so the organization admits the take only for the version it runs.
 */
export const registeredCode = (input: {
  readonly accepted: ReadonlyArray<string>;
  readonly importPackage: ImportPackage;
}): IWorkflowCode<ReadonlyArray<AnyWorkflow<never>>> => {
  /** The code loaded for each `name@version`, kept for as long as the machine runs: few versions reach one machine. */
  const loaded = new Map<string, AnyWorkflow<never>>();
  /** Why each accepted workflow was last left out, so a reason repeated every turn is logged once. */
  const leftOut = new Map<string, string>();

  const leaveOut = (workflow: string, reason: string) =>
    Effect.gen(function* () {
      if (!Option.contains(Option.fromUndefinedOr(leftOut.get(workflow)), reason))
        yield* Effect.logWarning(`this machine takes no step of ${workflow}: ${reason}`);
      leftOut.set(workflow, reason);
    });

  /** The workflow named `workflow` in its package at `registered`, checked to say it is that package at that version. */
  const load = (workflow: string, registered: RegisteredPackage): Effect.Effect<Result.Result<AnyWorkflow<never>, string>> =>
    Effect.gen(function* () {
      const key = `${registered.name}@${registered.version}`;
      // The organization names the package: only a plain name and version reach whatever installs it.
      if (!isPackageSpec(key)) return Result.fail(`${key} is no package name and version a machine installs`);
      const maybeKept = Option.fromUndefinedOr(loaded.get(key));
      if (Option.isSome(maybeKept)) return Result.succeed(maybeKept.value);
      const imported = yield* Effect.result(input.importPackage(registered));
      if (Result.isFailure(imported)) return Result.fail(`${key} could not be loaded: ${imported.failure}`);
      const maybeWorkflow = findWorkflow({ exports: imported.success, workflow });
      if (Option.isNone(maybeWorkflow)) return Result.fail(`${key} exports no workflow named ${workflow}`);
      const found = maybeWorkflow.value;
      if (!Option.exists(found.package, (own) => own.name === registered.name && own.version === registered.version)) {
        return Result.fail(`what ${key} exports says it is another package or version, so it is not run as ${key}`);
      }
      loaded.set(key, found);
      return Result.succeed(found);
    });

  return {
    *current(platform) {
      const maybeBudgets = yield* platform.budgets();
      const rows = Option.getOrElse(maybeBudgets, () => []);
      const workflows: Array<AnyWorkflow<never>> = [];
      const versions: Record<string, string> = {};
      for (const name of Arr.dedupe(input.accepted)) {
        if (Option.isNone(maybeBudgets)) {
          yield* leaveOut(name, "its organization doesn't say which version it runs");
          continue;
        }
        const maybeRow = Arr.findFirst(rows, (row) => row.workflow === name);
        if (Option.isNone(maybeRow)) {
          yield* leaveOut(name, "its organization hasn't installed it, or this machine may not serve it");
          continue;
        }
        const maybePackage = Option.fromUndefinedOr(maybeRow.value.package);
        if (Option.isNone(maybePackage)) {
          yield* leaveOut(name, "it isn't registered, or was registered from no package, so there is no version to load");
          continue;
        }
        const registered = { name: maybePackage.value.name, version: maybePackage.value.version };
        const found = yield* load(name, registered);
        if (Result.isFailure(found)) {
          yield* leaveOut(name, found.failure);
          continue;
        }
        if (leftOut.has(name)) yield* Effect.log(`this machine takes the steps of ${name} again, at ${registered.name}@${registered.version}`);
        leftOut.delete(name);
        workflows.push(found.success);
        versions[name] = registered.version;
      }
      return {
        workflows,
        maybeSteps: Option.some(workflows.flatMap(longLivedStepsOf)),
        maybePackageVersions: Option.some(versions),
        maybeBudgets: Option.some(maybeBudgets),
      };
    },
  };
};

/**
 * The watch of a machine that never waits (`idle` of `First`), whose loop never asks it: were it asked, it would answer
 * that the machine stops.
 */
export const NO_WATCH: IWorkWatch<unknown, "stop"> = {
  *nextAnswer() {
    return Option.some("stop" as const);
  },
  read: () => "stop",
};

/**
 * A session the machine never renews itself: a droplet's that lasts as long as its launch, which the launcher removes the
 * machine by the end of, or a laptop's, which jive-daemon keeps and renews and which never reaches the machine's code.
 */
export const unrenewedSession = <Session>(input: { readonly session: Session; readonly platform: WorkerClient }): IWorkerSignIn<Session> => ({
  first: input.session,
  deadlineOf: () => Option.none(),
  *renew() {
    return Option.none();
  },
  platformWith: () => input.platform,
});
