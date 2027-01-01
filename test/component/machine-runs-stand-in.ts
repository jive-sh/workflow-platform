import { actionGeneric } from "convex/server";
import { v } from "convex/values";
import { Option } from "effect";
import { ACCOUNT, type CloudMachine, machineSpec, request, type Stand } from "./machine-runs-setup";

/** A call the stand-in connector was asked: which operation, for which machine, through which connection. */
export interface Call {
  readonly operation: string;
  readonly worker: string;
  readonly connection: string;
}

/**
 * The stand-in stateless connector's `workers` module: it keeps nothing of a machine but what `cloud`, its cloud, shows, and
 * does what `stand` says to. What each machine was given to report with goes in `given`, and each call in `calls`.
 */
export const standInWorkers = (input: {
  readonly cloud: Map<string, CloudMachine>;
  readonly stand: Stand;
  readonly given: Map<string, { readonly url: string; readonly secret: string }>;
  readonly calls: Array<Call>;
}) => {
  const { cloud, stand, given, calls } = input;
  const viewOf = (worker: string, one: CloudMachine) => ({ id: worker, state: one.state, resources: one.resources, createdAt: one.createdAt });
  const through = (operation: string, args: { readonly worker: string; readonly connection: string }) => {
    calls.push({ operation, worker: args.worker, connection: args.connection });
    if (stand.failing.has(args.connection)) throw new Error("the connection's sign-in was ended");
  };
  return {
    createMachine: actionGeneric({
      args: { ...request, spec: machineSpec },
      handler: (_, args) => {
        through("createMachine", args);
        given.set(args.worker, args.spec.report);
        const made = { state: "starting" as const, resources: 3, createdAt: Date.now(), deployment: args.deployment };
        if (stand.create === "refused half made") {
          cloud.set(args.worker, { ...made, state: "stopped", resources: 1 });
          return { status: "refused", reason: "the droplet could not be made" };
        }
        if (stand.create === "lost before making") throw new Error("the answer was lost");
        cloud.set(args.worker, made);
        if (stand.create === "lost after making") throw new Error("the answer was lost");
        return { status: "created", machine: viewOf(args.worker, made), account: ACCOUNT };
      },
    }),
    getMachine: actionGeneric({
      args: request,
      handler: (_, args) => {
        through("getMachine", args);
        const maybeMachine = Option.fromUndefinedOr(cloud.get(args.worker));
        if (Option.isNone(maybeMachine)) return { status: "gone" };
        // The machine has booted by the time it is first read.
        if (maybeMachine.value.state === "starting") maybeMachine.value.state = "running";
        return { status: "found", machine: viewOf(args.worker, maybeMachine.value), account: ACCOUNT };
      },
    }),
    destroyMachine: actionGeneric({
      args: request,
      handler: (_, args) => {
        through("destroyMachine", args);
        if (stand.destroyLeaves > 0) {
          stand.destroyLeaves--;
          return { status: "pending", reason: "a firewall is still attached" };
        }
        cloud.delete(args.worker);
        return { status: "gone" };
      },
    }),
    listMachines: actionGeneric({
      args: { connection: v.string(), organization: v.string(), id: v.string(), deployment: v.string() },
      handler: (_, args) => ({
        status: "listed",
        machines: [...cloud].filter(([, one]) => one.deployment === args.deployment).map(([worker, one]) => viewOf(worker, one)),
      }),
    }),
    // A launch started before 8.0.0 keeps the bound contract, which connector 0.10.0 still has.
    getBound: actionGeneric({
      args: { connection: v.string(), organization: v.string(), id: v.string(), owner: v.string(), worker: v.string() },
      handler: (_, args) => {
        through("getBound", args);
        return { status: "found", resource: { id: args.worker, pool: args.id, state: "succeeded", exitCode: 0, output: "" } };
      },
    }),
    removeBound: actionGeneric({
      args: { connection: v.string(), organization: v.string(), id: v.string(), owner: v.string(), worker: v.string() },
      handler: (_, args) => {
        through("removeBound", args);
        return { status: "removed" };
      },
    }),
  };
};
