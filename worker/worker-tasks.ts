import { Effect, Option, Struct } from "effect"
import { type ITasks, TasksCallFailed } from "../src/definition/tasks"
import type { IWorkflowPlatformClient, TakenStep } from "./platform-client"

/** The `Tasks` a worker gives one run: every read goes to Convex as that run's, which checks the step may make it. */
export class RunTasks implements ITasks {
  constructor(
    private readonly client: IWorkflowPlatformClient,
    private readonly taken: TakenStep,
  ) {}

  *find(input: Parameters<ITasks["find"]>[0]) {
    return yield* Effect.mapError(
      Effect.gen(() =>
        this.client.findTasks({
          workflow: this.taken.workflow,
          run: this.taken.run,
          in: Option.getOrElse(Option.fromUndefinedOr(input.workflow), () => this.taken.workflow),
          ...Struct.pick(input, ["limit", "where", "at"]),
        }),
      ),
      (cause) => new TasksCallFailed({ cause }),
    )
  }
}
