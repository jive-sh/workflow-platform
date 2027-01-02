import { v, type VAny } from "convex/values";
import { modelWindow } from "../src/activity-validators";
import { outsideFailureValidator, placeRefValidator, taskFileValidator } from "../src/graph";
import { modelChoiceValidator } from "../src/model-selection";
import { modelReportOnly } from "../src/workflows/model-offers";

/**
 * What a worker sends, as JSON: to the organization's worker functions, and to the thread that sends a run's heartbeats. A
 * field that may be missing is missing there. `platform-client.ts` holds the types these state.
 */

const json: VAny<unknown> = v.any();
/** Fields of a task as its workflow's schema encodes them. */
const encodedFields = v.record(v.string(), json);

/** A write to another task as a worker reports it: its files already kept in the organization's file store. */
export const reportedOtherWrite = v.object({
  workflow: v.string(),
  task: v.string(),
  fields: v.optional(encodedFields),
  files: v.optional(v.array(taskFileValidator)),
  note: v.string(),
  requeue: v.optional(v.object({ event: v.string() })),
});

/** A step's end state, beside the run's measurements. */
export const completion = v.object({
  run: v.string(),
  workflow: v.string(),
  endState: v.string(),
  fields: v.optional(encodedFields),
  files: v.optional(v.array(taskFileValidator)),
  note: v.optional(v.string()),
  /** From a step that syncs a declared item list: every item on it, as encoded task fields. */
  listed: v.optional(v.array(json)),
  /** Writes to other tasks, applied with the run's own result. */
  others: v.optional(v.array(reportedOtherWrite)),
});

/** A failed run, beside its measurements. */
export const failure = v.object({
  workflow: v.string(),
  run: v.string(),
  error: v.string(),
  outside: v.optional(outsideFailureValidator),
});

/** A model a worker's machine can run now. */
export const modelOffer = v.object({
  ...modelChoiceValidator.fields,
  available: v.boolean(),
  windows: v.optional(v.union(v.array(modelWindow), v.null())),
  /** The public plan name, when the provider gives one. */
  plan: v.optional(v.string()),
});

export const taking = v.object({
  worker: v.string(),
  steps: v.array(v.object({ workflow: v.string(), step: v.string() })),
  leaseMs: v.number(),
  modelPriority: v.optional(v.literal(true)),
  modelGroups: v.optional(v.literal(true)),
  modelOffers: v.optional(v.array(modelOffer.extend({ workflow: v.string() }))),
  reportOnly: v.optional(modelReportOnly),
  /** The version of each workflow's package on a machine that brings its own, for an organization that takes only some. */
  packageVersions: v.optional(v.record(v.string(), v.string())),
});

/** Which tasks a run asks for. */
export const findingTasks = v.object({
  workflow: v.string(),
  run: v.string(),
  in: v.string(),
  where: v.optional(encodedFields),
  at: v.optional(placeRefValidator),
  limit: v.number(),
});

/** A run's claim of a key for its task, and the end states it takes a holder's claim over from. */
export const claimingKey = v.object({ workflow: v.string(), run: v.string(), key: v.string(), takeOverFrom: v.array(v.string()) });

/** At most one is there: the deployment's admin key where the functions are internal, or the worker's synced session. */
const credentialFields = { adminKey: v.optional(v.string()), sessionToken: v.optional(v.string()) };
export const credentials = v.object(credentialFields);

const heartbeatTargetFields = { url: v.string(), heartbeat: v.string(), ...credentialFields };
export const heartbeatTarget = v.object(heartbeatTargetFields);

/** A run to keep alive, as it is sent to the heartbeat thread. */
export const heartbeatsOfRun = v.object({ ...heartbeatTargetFields, workflow: v.string(), run: v.string(), leaseMs: v.number() });
