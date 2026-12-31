import { Effect, Option, Record } from "effect";
import { type IResources, ResourceCallFailed, ResourceCallRefused } from "../src/definition/resources";
import type { BoundResource } from "../src/graph";
import type { IResourceCalls, TakenStep } from "./platform-client";

/** What the organization bound a resource of a taken step to; none when the take names no such resource. */
export const boundResource = (taken: Pick<TakenStep, "maybeResources">, name: string): Option.Option<BoundResource> =>
  Option.flatMap(taken.maybeResources, Record.get(name));

/** The tag of the worker's own refusal of a call outside what the run may reach. */
const OUTSIDE_STEP_ACCESS = "OutsideStepAccess";

/**
 * The `Resources` a worker gives one run: every call goes to the organization's server as that run's, which checks it
 * again. A call outside what the run may reach is refused here, before anything is sent.
 */
export class RunResources implements IResources {
  constructor(
    private readonly maybeCalls: Option.Option<IResourceCalls>,
    private readonly taken: TakenStep,
    private readonly declared: ReadonlyArray<string>,
  ) {}

  *call(input: Parameters<IResources["call"]>[0]) {
    const call = `${input.module}.${input.function}`;
    const refused = (message: string) => new ResourceCallRefused({ resource: input.resource, call, refusal: { tag: OUTSIDE_STEP_ACCESS, message } });
    if (!this.declared.includes(input.resource)) {
      return yield* Effect.fail(refused(`step ${this.taken.step} does not list the resource ${input.resource} in its access`));
    }
    const maybeBinding = boundResource(this.taken, input.resource);
    if (Option.isNone(this.maybeCalls) || Option.exists(maybeBinding, ({ connection }) => connection === "worker")) {
      return yield* Effect.fail(refused("this resource has no remote connector grant"));
    }
    const calls = this.maybeCalls.value;
    const given = input.args;
    // The model of a selected resource is the selection's, and it does only what its interface is for.
    const maybeSelected = Option.filter(this.taken.maybeModelChoice, ({ resource }) => resource === input.resource);
    const generates = Option.exists(maybeBinding, ({ type }) => type === "generative-inference");
    if (Option.isSome(maybeSelected) && call !== (generates ? "inference.generate" : "classifiers.classify")) {
      return yield* Effect.fail(refused("operation does not match the selected model"));
    }
    const args = Option.match(maybeSelected, { onNone: () => given, onSome: ({ model }) => (generates ? { ...given, model } : given) });
    // The organization's refusal reaches the step as it is; a call that got no answer is the resource's failure.
    return yield* Effect.mapError(
      Effect.gen(() => calls.call({ run: this.taken.run, resource: input.resource, module: input.module, function: input.function, args })),
      (error) => (error._tag === "PlatformCallFailed" ? new ResourceCallFailed({ resource: input.resource, call, cause: error }) : error),
    );
  }
}
