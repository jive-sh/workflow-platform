import { Effect } from "effect"
import { type ITasks, type TasksAt, TasksCallFailed } from "../src/definition/tasks"
import type { IWorkflowPlatformClient, TakenStep } from "./platform-client"

/** The `Tasks` a worker gives one run: every read goes to Convex as that run's, which checks the step may make it. */
export class RunTasks implements ITasks {
  constructor(
    private readonly client: IWorkflowPlatformClient,
    private readonly taken: TakenStep,
  ) {}

  *find(input: { readonly workflow?: string; readonly where?: Readonly<Record<string, unknown>>; readonly at?: TasksAt; readonly limit: number }) {
    return yield* Effect.mapError(
      Effect.gen(() =>
        this.client.findTasks({
          workflow: this.taken.workflow,
          run: this.taken.run,
          in: input.workflow ?? this.taken.workflow,
          limit: input.limit,
          ...(input.where !== undefined ? { where: input.where } : {}),
          ...(input.at !== undefined ? { at: input.at } : {}),
        }),
      ),
      (cause) => new TasksCallFailed({ cause }),
    )
  }
}
