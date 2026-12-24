import { Effect, Option } from "effect"
import { type IResources, ResourceCallFailed } from "../src/definition/resources"
import type { IResourceCalls, TakenStep } from "./platform-client"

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

  *call(input: { readonly resource: string; readonly module: string; readonly function: string; readonly args?: Readonly<Record<string, unknown>> }) {
    const call = `${input.module}.${input.function}`
    if (!this.declared.includes(input.resource)) {
      return yield* Effect.fail(new ResourceCallFailed({ resource: input.resource, call, cause: `step ${this.taken.step} does not list the resource ${input.resource} in its access` }))
    }
    const calls = Option.getOrUndefined(this.maybeCalls)
    if (!calls || this.taken.resources?.[input.resource]?.connection === "worker") {
      return yield* Effect.fail(new ResourceCallFailed({ resource: input.resource, call, cause: "this resource has no remote connector grant" }))
    }
    const choice = this.taken.modelChoice
    let args = input.args ?? {}
    if (choice?.resource === input.resource) {
      const generate = this.taken.resources?.[input.resource]?.type === "generative-inference"
      if (generate ? call !== "inference.generate" : call !== "classifiers.classify") {
        return yield* Effect.fail(new ResourceCallFailed({ resource: input.resource, call, cause: "operation does not match the selected model" }))
      }
      if (generate) args = { ...args, model: choice.model }
    }
    return yield* Effect.mapError(
      Effect.gen(() => calls.call({ run: this.taken.run, resource: input.resource, module: input.module, function: input.function, args })),
      (cause) => new ResourceCallFailed({ resource: input.resource, call, cause }),
    )
  }
}
