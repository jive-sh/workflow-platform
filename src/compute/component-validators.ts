import { v } from "convex/values";
import { budgetsValidator, graphValidator, workflowPackageValidator } from "../graph";

/** What the launcher asks a workflow's component and is answered, as JSON. `bindings.ts` holds the types these state. */

/** A workflow as its component has it registered. */
export const registration = v.object({ graph: graphValidator, package: v.optional(workflowPackageValidator) });
/** What `workflows.get` answers: the registration with the workflow's budgets now; null for a workflow that isn't registered. */
export const maybeRegistration = v.union(v.object({ ...registration.fields, budgets: budgetsValidator }), v.null());

/** A machine that is starting or running, as the component counts it. */
export const reservation = v.object({
  worker: v.string(),
  resource: v.string(),
  step: v.optional(v.string()),
  draining: v.optional(v.boolean()),
  proposed: v.optional(v.boolean()),
});
/** The steps a resource's machines could run now, and how many machines it may have at most. */
export const capacity = v.object({ resource: v.string(), most: v.optional(v.number()), steps: v.array(v.string()) });
/** What a warm machine's step is watched by (`worker.waiting`), and what decides whether it could take a task; null for one not registered. */
export const waitingFor = v.object({ workflow: v.string(), step: v.string() });
export const waitingAnswer = v.union(
  v.null(),
  v.object({ paused: v.boolean(), heads: v.array(v.string()), running: v.number(), limit: v.number(), inProgress: v.optional(v.number()) }),
);
/** A workflow's steps that run on machines, each with the places it takes its tasks from (`worker.hasMachineWork`). */
export const machineWorkFor = v.object({ workflow: v.string(), steps: v.array(v.object({ step: v.string(), places: v.array(v.string()) })) });
/** Which worker's runs of a workflow are asked for (`worker.hasTaken`): its device, `compute:<pool>/<name>` for a machine. */
export const takenBy = v.object({ workflow: v.string(), worker: v.string() });
export const demand = v.object({
  workflow: v.string(),
  live: v.array(reservation),
  available: v.array(capacity),
  refreshOnly: v.optional(v.boolean()),
  confirm: v.optional(v.string()),
});
