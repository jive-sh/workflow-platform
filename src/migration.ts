import { internalMutationGeneric, type FunctionReference } from "convex/server";
import { ConvexError, type Infer, v } from "convex/values";
import { Option } from "effect";
import { noteWriterValidator, taskFileValidator, travelledValidator } from "./graph";

export const migrationOwnerValidator = v.object({ workflow: v.string(), id: v.string(), version: v.string(), generation: v.number() });
export type MigrationOwner = Infer<typeof migrationOwnerValidator>;
export const migrationArgs = {
  workflow: v.string(),
  sourceId: v.string(),
  key: v.optional(v.string()),
  sourceKeys: v.optional(v.array(v.string())),
  fields: v.any(),
  files: v.optional(v.array(taskFileValidator)),
  startedBy: v.string(),
  at: v.union(v.object({ end: v.string() }), v.object({ line: v.string() }), v.object({ step: v.string(), from: v.string() })),
  enteredAt: v.number(),
  travelled: v.optional(travelledValidator),
  priorFailures: v.optional(v.number()),
  notBefore: v.optional(v.number()),
  createdAt: v.optional(v.number()),
  notes: v.array(
    v.object({ ordinal: v.optional(v.number()), at: v.number(), note: v.string(), step: v.optional(v.string()), by: v.optional(noteWriterValidator) }),
  ),
};
export const snapshot = v.object(migrationArgs);
export type TaskSnapshot = Infer<typeof snapshot>;
type Destination = {
  tasks: { importTask: FunctionReference<"mutation", "internal", TaskSnapshot & { owner: MigrationOwner }, string> };
};

/** Bind the component and registration in deployment code. Neither is supplied by the invoking migration. */
export const taskMigration = (component: Destination, owner: MigrationOwner) =>
  internalMutationGeneric({
    args: migrationArgs,
    returns: v.string(),
    handler: async (ctx, args): Promise<string> => {
      if (Option.isSome(Option.fromNullOr(await ctx.auth.getUserIdentity()))) throw new ConvexError("Only the deployment may migrate tasks");
      if (args.workflow !== owner.workflow) throw new ConvexError("Wrong migration owner");
      return ctx.runMutation(component.tasks.importTask, { ...args, owner });
    },
  });
