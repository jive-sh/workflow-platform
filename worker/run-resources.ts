import { Effect } from "effect"
import { type IResources, ResourceCallFailed } from "../src/definition/resources"
import type { IResourceCalls, TakenStep } from "./platform-client"

/**
 * The `Resources` a worker gives one run: every call goes to the organization's server as that run's, which checks it
 * again. A resource the step's access doesn't list is refused here, before anything is sent.
 */
export class RunResources implements IResources {
  constructor(
    private readonly calls: IResourceCalls,
    private readonly taken: TakenStep,
    private readonly declared: ReadonlyArray<string>,
  ) {}

  *call(input: { readonly resource: string; readonly module: string; readonly function: string; readonly args?: Readonly<Record<string, unknown>> }) {
    const call = `${input.module}.${input.function}`
    if (!this.declared.includes(input.resource)) {
      return yield* Effect.fail(new ResourceCallFailed({ resource: input.resource, call, cause: `step ${this.taken.step} does not list the resource ${input.resource} in its access` }))
    }
    return yield* Effect.mapError(
      Effect.gen(() => this.calls.call({ run: this.taken.run, resource: input.resource, module: input.module, function: input.function, args: input.args ?? {} })),
      (cause) => new ResourceCallFailed({ resource: input.resource, call, cause }),
    )
  }
}
