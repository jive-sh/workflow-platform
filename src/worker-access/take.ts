import type { GenericMutationCtx } from "convex/server";
import { type Infer, type ObjectType, v } from "convex/values";
import { Option, Record, Schema } from "effect";
import { isTrue, optionalField } from "../optional-field";
import type { workerTakenTask } from "../workflows/component-validators";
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

/** A task a worker took, as the workflow's component gives it out. */
export type Taken = Infer<typeof workerTakenTask>;
const RecordedRun = Schema.Struct({ run: Schema.String, workflow: Schema.String, step: Schema.String, task: Schema.Struct({ id: Schema.String }) });
/** The internal `take` answers what the component gave out. What is recorded of the run is checked. */
const isTaken = (answer: unknown): answer is Taken => Schema.is(RecordedRun)(answer);

/** Finds a worker the oldest task it may run, under its device's own name. */
export const taskFinder = (input: Pick<WorkerAccessInput, "workflows" | "requirePackageVersionFor" | "workerModelResources" | "maybeWorkerScopedPool">) => {
  const { workflows, workerModelResources, maybeWorkerScopedPool } = input;
  const versioned = new Set(input.requirePackageVersionFor);

  /**
   * Only a launcher-bound compute session can enter the compute namespace. The internal take checks the launch
   * against the installed workflow and its live bindings in this transaction.
   */
  const mayNameCompute = ({ device }: Worker): boolean =>
    Option.getOrElse(
      Option.map(maybeWorkerScopedPool, (pool) => device.startsWith(`compute:${pool}/`)),
      () => true,
    );

  /** The workflows a worker may take steps of, of those it asked for, and what its machine reports of its own models for each. */
  const admit = async (ctx: GenericMutationCtx<WorkerModel>, who: Worker, args: Taking) => {
    const offers = Option.getOrElse(Option.fromUndefinedOr(args.modelOffers), () => []);
    refuseMoreThan("the list of model offers", offers.length, 200);
    const versions = Option.getOrElse(Option.fromUndefinedOr(args.packageVersions), () => ({}));
    const mayOffer = isTrue(Option.fromUndefinedOr(args.modelGroups));
    const admitted = new Set<string>();
    const reports: Array<ModelReport> = [];
    const maybeRefresh = Option.fromUndefinedOr(args.reportOnly);
    const requested = new Set(args.steps.map((step) => step.workflow));
    if (Option.isSome(maybeRefresh)) {
      const { workflow, run, observedAt } = maybeRefresh.value;
      refuseWorkflow(who, workflow);
      if (args.steps.length > 0 || isComputeWorker(who) || !mayOffer || offers.length === 0 || Object.keys(versions).length !== 1) return { admitted, reports };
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
      if (!Option.contains(findRegisteredVersion(await ctx.runQuery(workflows.workflow, { workflow })), version)) continue;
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

  return async (ctx: GenericMutationCtx<WorkerModel>, who: Worker, args: Taking): Promise<Option.Option<Taken>> => {
    refuseMoreThan("the list of steps", args.steps.length, 200);
    for (const step of args.steps) refuseWorkflow(who, step.workflow);
    if (isComputeWorker(who) && !mayNameCompute(who)) return Option.none();
    refuseLease(args.leaseMs);
    const maybeRefresh = Option.fromUndefinedOr(args.reportOnly);
    const { admitted, reports } = await admit(ctx, who, args);
    if (admitted.size === 0 || (Option.isSome(maybeRefresh) && reports.length !== 1)) return Option.none();
    const maybeAnswer = Option.fromNullishOr(
      await ctx.runMutation(workflows.take, {
        worker: who.device,
        steps: args.steps.filter(({ workflow }) => admitted.has(workflow)),
        leaseMs: args.leaseMs,
        ...optionalField("reportOnly", maybeRefresh),
        ...(isTrue(Option.fromUndefinedOr(args.modelPriority)) ? { modelPriority: true } : {}),
        ...(isTrue(Option.fromUndefinedOr(args.modelGroups)) ? { modelGroups: true } : {}),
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
