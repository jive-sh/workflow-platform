import { Effect, Option, Record } from "effect"
import { type IResources, ResourceCallFailed } from "../src/definition/resources"
import type { BoundResource } from "../src/graph"
import type { IResourceCalls, TakenStep } from "./platform-client"

/** What the organization bound a resource of a taken step to; none when the take names no such resource. */
export const boundResource = (taken: Pick<TakenStep, "resources">, name: string): Option.Option<BoundResource> =>
  Option.flatMap(Option.fromUndefinedOr(taken.resources), Record.get(name))

/**
 * The `Resources` a worker gives one run: every call goes to the organization's server as that run's, which checks it
 * again. A resource the step's access doesn't list is refused here, before anything is sent.
 */
export class RunResources implements IResources {
  constructor(
    private readonly maybeCalls: Option.Option<IResourceCalls>,
    private readonly taken: TakenStep,
    private readonly declared: ReadonlyArray<string>,
  ) {}

  *call(input: Parameters<IResources["call"]>[0]) {
    const call = `${input.module}.${input.function}`
    const refusal = (cause: unknown) => new ResourceCallFailed({ resource: input.resource, call, cause })
    if (!this.declared.includes(input.resource)) {
      return yield* Effect.fail(refusal(`step ${this.taken.step} does not list the resource ${input.resource} in its access`))
    }
    const maybeBinding = boundResource(this.taken, input.resource)
    if (Option.isNone(this.maybeCalls) || Option.exists(maybeBinding, ({ connection }) => connection === "worker")) {
      return yield* Effect.fail(refusal("this resource has no remote connector grant"))
    }
    const calls = this.maybeCalls.value
    const given = Option.getOrElse(Option.fromUndefinedOr(input.args), () => ({}))
    // The model of a selected resource is the selection's, and it does only what its interface is for.
    const maybeSelected = Option.filter(Option.fromUndefinedOr(this.taken.modelChoice), ({ resource }) => resource === input.resource)
    const generates = Option.exists(maybeBinding, ({ type }) => type === "generative-inference")
    if (Option.isSome(maybeSelected) && call !== (generates ? "inference.generate" : "classifiers.classify")) {
      return yield* Effect.fail(refusal("operation does not match the selected model"))
    }
    const args = Option.match(maybeSelected, { onNone: () => given, onSome: ({ model }) => (generates ? { ...given, model } : given) })
    return yield* Effect.mapError(
      Effect.gen(() => calls.call({ run: this.taken.run, resource: input.resource, module: input.module, function: input.function, args })),
      refusal,
    )
  }
}
