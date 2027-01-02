import { internalMutationGeneric, mutationGeneric, queryGeneric, type MutationBuilder, type QueryBuilder } from "convex/server";
import { v } from "convex/values";
import { Option } from "effect";
import { optionalField } from "../optional-field";
import { workerChecks, type AuthorizeWorkerSession, type WorkerModel } from "../worker-access/checks";
import { refuseWorkflow, type Worker, type WorkerPurpose } from "../worker-access/claims";
import type { WorkerFunctionReference } from "../worker-access/settings";
import { workerPoolEnqueueTaskArgs, workerPoolStepValidator } from "./validators";

const query: QueryBuilder<WorkerModel, "public"> = queryGeneric;
const mutation: MutationBuilder<WorkerModel, "public"> = mutationGeneric;
const internalMutation: MutationBuilder<WorkerModel, "internal"> = internalMutationGeneric;

/** References to a mounted `workflowPlatform` component's `workerPool` module. */
export interface WorkerPoolComponentRefs {
  readonly register: WorkerFunctionReference<"mutation">;
  readonly heartbeat: WorkerFunctionReference<"mutation">;
  readonly drain: WorkerFunctionReference<"mutation">;
  readonly unregister: WorkerFunctionReference<"mutation">;
  readonly assignedTasks: WorkerFunctionReference<"query">;
  readonly claimTask: WorkerFunctionReference<"mutation">;
  readonly completeTask: WorkerFunctionReference<"mutation">;
  readonly failTask: WorkerFunctionReference<"mutation">;
  readonly enqueueTask: WorkerFunctionReference<"mutation">;
}

export interface WorkerPoolFunctionsInput {
  /** The Jive organization whose server this is. */
  readonly organization: string;
  /**
   * Authorizes a worker's derived per-organization `sessionToken` (`jive_org_...`) — accepting both synced
   * organization sessions (personal devices / CLI) and verified launch-bound compute worker sessions.
   * Zero `POST /worker/token` exchange is used; fails closed when absent.
   */
  readonly maybeAuthorizeSession: Option.Option<AuthorizeWorkerSession>;
  /**
   * Optional per-purpose workflow allowlist for synced-session local workers; with none, authorized local workers may
   * serve any installed workflow.
   */
  readonly maybeWorkerWorkflows: Option.Option<Readonly<Record<WorkerPurpose, ReadonlyArray<string>>>>;
  /** References to the mounted component's `workerPool` functions. */
  readonly pool: WorkerPoolComponentRefs;
}

/** Defaults for `workerPoolFunctions`: synced-session worker calls fail closed and no workflow allowlist is applied. */
export const WORKER_POOL_DEFAULTS: Pick<WorkerPoolFunctionsInput, "maybeAuthorizeSession" | "maybeWorkerWorkflows"> = {
  maybeAuthorizeSession: Option.none(),
  maybeWorkerWorkflows: Option.none(),
};

/**
 * Derives the trusted, injective pool `owner` identity from an authenticated `Worker`.
 * Never accepts a client-supplied owner string.
 */
export const workerOwnerOf = (organization: string, who: Worker): string =>
  Option.match(who.maybeAccount, {
    onNone: () => `compute:${organization}`,
    onSome: (accountId) => `account:${accountId}`,
  });

/**
 * First-party organization worker pool endpoints (`register`, `heartbeat`, `drain`, `unregister`, `assignedTasks`,
 * `claimTask`, `completeTask`, `failTask`, plus internal `enqueueTask`), wired through the platform's factory-hook
 * pattern (`maybeAuthorizeSession`, `maybeWorkerWorkflows`).
 *
 * Every public endpoint derives `(owner, deviceId)` strictly from the verified organization or launch-bound session
 * token via `workerChecks` and forwards that explicit trusted identity into the component — never trusting any
 * client-supplied owner or device ID.
 */
export const workerPoolFunctions = (input: WorkerPoolFunctionsInput) => {
  const { organization, maybeAuthorizeSession, maybeWorkerWorkflows, pool } = input;
  const { worker } = workerChecks({ organization, maybeAuthorizeSession, maybeWorkerWorkflows });

  return {
    /** Registers or updates this authenticated worker device in the organization's first-party worker pool. */
    register: mutation({
      args: {
        sessionToken: v.string(),
        runnerGroup: v.string(),
        image: v.optional(v.string()),
        steps: v.optional(v.array(workerPoolStepValidator)),
        maxConcurrency: v.optional(v.number()),
        warmKeys: v.optional(v.array(v.string())),
        ttlMs: v.optional(v.number()),
      },
      handler: async (ctx, args) => {
        const who = await worker(ctx, "work", args.sessionToken);
        const maybeSteps = Option.fromUndefinedOr(args.steps);
        if (Option.isSome(maybeSteps)) {
          for (const step of maybeSteps.value) refuseWorkflow(who, step.workflow);
        }
        return ctx.runMutation(pool.register, {
          owner: workerOwnerOf(organization, who),
          deviceId: who.device,
          deviceName: who.deviceName,
          runnerGroup: args.runnerGroup,
          ...optionalField("image", Option.fromUndefinedOr(args.image)),
          ...optionalField("steps", maybeSteps),
          ...optionalField("maxConcurrency", Option.fromUndefinedOr(args.maxConcurrency)),
          ...optionalField("warmKeys", Option.fromUndefinedOr(args.warmKeys)),
          ...optionalField("ttlMs", Option.fromUndefinedOr(args.ttlMs)),
        });
      },
    }),

    /** Isolated per-device ~60s heartbeat renewal for this authenticated worker. */
    heartbeat: mutation({
      args: {
        sessionToken: v.string(),
        ttlMs: v.optional(v.number()),
        warmKeys: v.optional(v.array(v.string())),
      },
      handler: async (ctx, args) => {
        const who = await worker(ctx, "work", args.sessionToken);
        return ctx.runMutation(pool.heartbeat, {
          owner: workerOwnerOf(organization, who),
          deviceId: who.device,
          ...optionalField("ttlMs", Option.fromUndefinedOr(args.ttlMs)),
          ...optionalField("warmKeys", Option.fromUndefinedOr(args.warmKeys)),
        });
      },
    }),

    /** Marks this authenticated worker as draining: active tasks finish, no new tasks are assigned. */
    drain: mutation({
      args: { sessionToken: v.string() },
      handler: async (ctx, args) => {
        const who = await worker(ctx, "work", args.sessionToken);
        return ctx.runMutation(pool.drain, {
          owner: workerOwnerOf(organization, who),
          deviceId: who.device,
        });
      },
    }),

    /** Unregisters this authenticated worker and safely returns active tasks to the queue with bounded reads. */
    unregister: mutation({
      args: { sessionToken: v.string() },
      handler: async (ctx, args) => {
        const who = await worker(ctx, "work", args.sessionToken);
        return ctx.runMutation(pool.unregister, {
          owner: workerOwnerOf(organization, who),
          deviceId: who.device,
        });
      },
    }),

    /**
     * Reactive per-device live query returning tasks assigned exclusively to this authenticated worker's
     * `(owner, deviceId)`. Zero 5s polling and zero cross-device thundering herd.
     */
    assignedTasks: query({
      args: {
        sessionToken: v.string(),
        runnerGroup: v.optional(v.string()),
      },
      handler: async (ctx, args) => {
        const who = await worker(ctx, "work", args.sessionToken);
        return ctx.runQuery(pool.assignedTasks, {
          owner: workerOwnerOf(organization, who),
          deviceId: who.device,
          ...optionalField("runnerGroup", Option.fromUndefinedOr(args.runnerGroup)),
        });
      },
    }),

    /** Claims an assigned task before its 20-second claim-timeout failover deadline. */
    claimTask: mutation({
      args: {
        sessionToken: v.string(),
        poolTaskId: v.string(),
        leaseMs: v.optional(v.number()),
      },
      handler: async (ctx, args) => {
        const who = await worker(ctx, "work", args.sessionToken);
        return ctx.runMutation(pool.claimTask, {
          owner: workerOwnerOf(organization, who),
          deviceId: who.device,
          poolTaskId: args.poolTaskId,
          ...optionalField("leaseMs", Option.fromUndefinedOr(args.leaseMs)),
        });
      },
    }),

    /** Completes a claimed task, freeing capacity and dispatching the next queued task to this device. */
    completeTask: mutation({
      args: {
        sessionToken: v.string(),
        poolTaskId: v.string(),
        warmKeys: v.optional(v.array(v.string())),
      },
      handler: async (ctx, args) => {
        const who = await worker(ctx, "work", args.sessionToken);
        return ctx.runMutation(pool.completeTask, {
          owner: workerOwnerOf(organization, who),
          deviceId: who.device,
          poolTaskId: args.poolTaskId,
          ...optionalField("warmKeys", Option.fromUndefinedOr(args.warmKeys)),
        });
      },
    }),

    /** Fails or releases a claimed task, freeing capacity and dispatching the next queued task. */
    failTask: mutation({
      args: {
        sessionToken: v.string(),
        poolTaskId: v.string(),
        error: v.string(),
        requeue: v.optional(v.boolean()),
      },
      handler: async (ctx, args) => {
        const who = await worker(ctx, "work", args.sessionToken);
        return ctx.runMutation(pool.failTask, {
          owner: workerOwnerOf(organization, who),
          deviceId: who.device,
          poolTaskId: args.poolTaskId,
          error: args.error,
          ...optionalField("requeue", Option.fromUndefinedOr(args.requeue)),
        });
      },
    }),

    /** Internal engine dispatch hook: enqueues a task and assigns it to an eligible available worker in O(1). */
    enqueueTask: internalMutation({
      args: workerPoolEnqueueTaskArgs.fields,
      handler: async (ctx, args) => ctx.runMutation(pool.enqueueTask, args),
    }),
  };
};
