import type { GenericMutationCtx } from "convex/server";
import { ConvexError, type Infer, type ObjectType, v } from "convex/values";
import { Option, Record, Schema } from "effect";
import { isTrue, optionalField } from "../optional-field";
import { runsOrganizationClassifierBesideLocalWriter, statedPlatformVersionOf, workflowVersionsOf } from "../platform-version";
import type { workerTakenTask } from "../workflows/component-validators";
import { MODEL_REPORT_RENEW_EVERY_MS } from "../workflows/take";
import { deviceResources, modelOffer, modelReportOnly, type ModelReport } from "../workflows/model-offers";
import { findDeviceRun, isComputeWorker, type WorkerModel } from "./checks";
import { refuseWorkflow, type Worker } from "./claims";
import { refuseLease, refuseMoreThan } from "./limits";
import { findRegisteredVersion } from "./registered";
import type { WorkerAccessInput } from "./settings";

export const takeArguments = {
  sessionToken: v.string(),
  worker: v.optional(v.string()),
  modelPriority: v.optional(v.boolean()),
  modelGroups: v.optional(v.boolean()),
  modelOffers: v.optional(v.array(modelOffer)),
  reportOnly: v.optional(modelReportOnly),
  steps: v.array(v.object({ workflow: v.string(), step: v.string() })),
  leaseMs: v.number(),
  packageVersions: v.optional(v.record(v.string(), v.string())),
};
type Taking = ObjectType<typeof takeArguments>;

/**
 * What a waiting worker reports of its own models between takes (`WorkerFunctions.reportModels`): each workflow it
 * serves with the version of its package it runs, as it would tell `take`, and its offers for them.
 */
export const reportModelsArguments = {
  sessionToken: v.string(),
  modelOffers: v.array(modelOffer),
  packageVersions: v.record(v.string(), v.string()),
};
type Reporting = ObjectType<typeof reportModelsArguments>;

/** What `admit` reads of a take or a report: the workflows asked about, the machine's offers and versions, and a run's refresh. */
interface Admitting {
  readonly requested: ReadonlyArray<string>;
  readonly offers: ReadonlyArray<Infer<typeof modelOffer>>;
  readonly versions: Readonly<Record<string, string>>;
  readonly mayOffer: boolean;
  readonly maybeRefresh: Option.Option<Infer<typeof modelReportOnly>>;
  /**
   * Whether a workflow is admitted only where the version reported is the one registered, read from its row. A renewal
   * leaves it to the workflow functions' `reportModels`, which keeps a report only for the registered version and reads
   * it from the registration's summary, so the graph is never read for it.
   */
  readonly checksRegisteredVersion: boolean;
}

/** A task a worker took, as the workflow's component gives it out. */
export type Taken = Infer<typeof workerTakenTask>;
const RecordedRun = Schema.Struct({ run: Schema.String, workflow: Schema.String, step: Schema.String, task: Schema.Struct({ id: Schema.String }) });
/** The internal `take` answers what the component gave out. What is recorded of the run is checked. */
const isTaken = (answer: unknown): answer is Taken => Schema.is(RecordedRun)(answer);

type AdmissionInput = Pick<WorkerAccessInput, "workflows" | "requirePackageVersionFor" | "workerModelResources">;

/** The workflows a worker may take steps of, of those it asked for, and what its machine reports of its own models for each. */
const admission = (input: AdmissionInput) => {
  const { workflows, workerModelResources } = input;
  const versioned = new Set(input.requirePackageVersionFor);
  return async (ctx: GenericMutationCtx<WorkerModel>, who: Worker, args: Admitting) => {
    const { offers, versions, mayOffer, maybeRefresh } = args;
    refuseMoreThan("the list of model offers", offers.length, 200);
    const admitted = new Set<string>();
    const reports: Array<ModelReport> = [];
    const requested = new Set(args.requested);
    if (Option.isSome(maybeRefresh)) {
      const { workflow, run, observedAt } = maybeRefresh.value;
      refuseWorkflow(who, workflow);
      const isOneWorkflow = Object.keys(workflowVersionsOf(versions)).length === 1;
      if (requested.size > 0 || isComputeWorker(who) || !mayOffer || offers.length === 0 || !isOneWorkflow) return { admitted, reports };
      const maybeTaken = await findDeviceRun(ctx, { run, device: who.device });
      if (!Option.exists(maybeTaken, (row) => row.workflow === workflow && row.takenAt <= observedAt)) return { admitted, reports };
      requested.add(workflow);
    }
    for (const workflow of requested) {
      const grants = deviceResources(workerModelResources, workflow);
      if (!versioned.has(workflow) && grants.length === 0) {
        admitted.add(workflow);
        continue;
      }
      const maybeReported = Option.filter(Record.get(versions, workflow), (version) => version !== "");
      if (Option.isNone(maybeReported)) continue;
      const version = maybeReported.value;
      if (args.checksRegisteredVersion && !Option.contains(findRegisteredVersion(await ctx.runQuery(workflows.workflow, { workflow })), version)) continue;
      admitted.add(workflow);
      if (grants.length === 0 || isComputeWorker(who)) continue;
      const maybeAccount = who.maybeAccount;
      if (Option.isNone(maybeAccount)) continue;
      const authorized = mayOffer ? offers.filter((one) => one.workflow === workflow && grants.includes(one.resource)) : [];
      if (Option.isSome(maybeRefresh) && authorized.length !== offers.length) continue;
      reports.push({ workflow, version, account: maybeAccount.value, device: who.device, offers: authorized });
    }
    return { admitted, reports };
  };
};

/** What a worker is told by an organization whose workflow functions keep no report between takes. */
const REPORTS_NOT_KEPT = "this organization keeps no model report between takes";

/**
 * Keeps a waiting worker's report of its own models current between its takes, under its device's own name: the same
 * admission as `take`'s, so only a signed-in person's machine running the registered version of a workflow it may serve
 * keeps a report, and only of the models its organization lets that workflow's workers offer. A machine the launcher
 * started has no models of its own and is refused. Answers how soon to renew it again.
 */
export const modelReportKeeper = (input: AdmissionInput) => {
  const admit = admission(input);
  return async (ctx: GenericMutationCtx<WorkerModel>, who: Worker, args: Reporting): Promise<{ readonly renewInMs: number }> => {
    const reportModels = Option.getOrThrowWith(input.workflows.maybeReportModels, () => new ConvexError({ tag: "WorkerRefused", message: REPORTS_NOT_KEPT }));
    if (isComputeWorker(who)) throw new ConvexError({ tag: "WorkerRefused", message: "a machine the launcher started has no models of its own to report" });
    const requested = Object.keys(workflowVersionsOf(args.packageVersions));
    refuseMoreThan("the list of workflows", requested.length, 200);
    for (const workflow of requested) refuseWorkflow(who, workflow);
    const { reports } = await admit(ctx, who, {
      requested,
      offers: args.modelOffers,
      versions: args.packageVersions,
      mayOffer: true,
      maybeRefresh: Option.none(),
      checksRegisteredVersion: false,
    });
    if (reports.length > 0) await ctx.runMutation(reportModels, { worker: who.device, modelReports: reports });
    return { renewInMs: MODEL_REPORT_RENEW_EVERY_MS };
  };
};

/** Finds a worker the oldest task it may run, under its device's own name. */
export const taskFinder = (input: AdmissionInput & Pick<WorkerAccessInput, "maybeWorkerScopedPool">) => {
  const { workflows, maybeWorkerScopedPool } = input;
  const admit = admission(input);

  /**
   * Only a launcher-bound compute session can enter the compute namespace. The internal take checks the launch
   * against the installed workflow and its live bindings in this transaction.
   */
  const mayNameCompute = ({ device }: Worker): boolean =>
    Option.getOrElse(
      Option.map(maybeWorkerScopedPool, (pool) => device.startsWith(`compute:${pool}/`)),
      () => true,
    );

  return async (ctx: GenericMutationCtx<WorkerModel>, who: Worker, args: Taking): Promise<Option.Option<Taken>> => {
    refuseMoreThan("the list of steps", args.steps.length, 200);
    for (const step of args.steps) refuseWorkflow(who, step.workflow);
    if (isComputeWorker(who) && !mayNameCompute(who)) return Option.none();
    refuseLease(args.leaseMs);
    const maybeRefresh = Option.fromUndefinedOr(args.reportOnly);
    const versions = Option.getOrElse(Option.fromUndefinedOr(args.packageVersions), () => ({}));
    const { admitted, reports } = await admit(ctx, who, {
      requested: args.steps.map(({ workflow }) => workflow),
      offers: Option.getOrElse(Option.fromUndefinedOr(args.modelOffers), () => []),
      versions,
      mayOffer: isTrue(Option.fromUndefinedOr(args.modelGroups)),
      maybeRefresh,
      checksRegisteredVersion: true,
    });
    if (admitted.size === 0 || (Option.isSome(maybeRefresh) && reports.length !== 1)) return Option.none();
    const maybeAnswer = Option.fromNullishOr(
      await ctx.runMutation(workflows.take, {
        worker: who.device,
        steps: args.steps.filter(({ workflow }) => admitted.has(workflow)),
        leaseMs: args.leaseMs,
        ...optionalField("reportOnly", maybeRefresh),
        ...(isTrue(Option.fromUndefinedOr(args.modelPriority)) ? { modelPriority: true } : {}),
        ...(isTrue(Option.fromUndefinedOr(args.modelGroups)) ? { modelGroups: true } : {}),
        ...(runsOrganizationClassifierBesideLocalWriter(statedPlatformVersionOf(versions)) ? { organizationClassifierBesideLocalWriter: true } : {}),
        ...(reports.length > 0 ? { modelReports: reports, managed: true } : {}),
      }),
    );
    if (Option.isSome(maybeRefresh) || Option.isNone(maybeAnswer)) return Option.none();
    const taken = Option.getOrThrowWith(Option.liftPredicate(isTaken)(maybeAnswer.value), () => new Error("the internal take answered no task"));
    const { run, workflow, step, task } = taken;
    refuseWorkflow(who, workflow);
    // The row is written in this same transaction, so a run is never without the device it belongs to.
    await ctx.db.insert("workerRuns", { run, device: who.device, workflow, step, task: task.id, takenAt: Date.now() });
    return Option.some(taken);
  };
};
