import { Effect, Option } from "effect";
import { type ITasks, TasksCallFailed } from "../src/definition/tasks";
import { optionalField } from "../src/optional-field";
import type { TakenStep, WorkflowPlatformClient } from "./platform-client";

/** The `Tasks` a worker gives one run: every read goes to Convex as that run's, which checks the step may make it. */
export class RunTasks implements ITasks {
  constructor(
    private readonly client: typeof WorkflowPlatformClient.Service,
    private readonly taken: TakenStep,
  ) {}

  *find(input: Parameters<ITasks["find"]>[0]) {
    return yield* Effect.mapError(
      Effect.gen(() =>
        this.client.findTasks({
          workflow: this.taken.workflow,
          run: this.taken.run,
          in: Option.getOrElse(input.maybeWorkflow, () => this.taken.workflow),
          limit: input.limit,
          ...optionalField("where", input.maybeWhere),
          ...optionalField("at", input.maybeAt),
        }),
      ),
      (cause) => new TasksCallFailed({ cause }),
    );
  }

  *claimKey(input: Parameters<ITasks["claimKey"]>[0]) {
    return yield* Effect.mapError(
      Effect.gen(() => this.client.claimKey({ workflow: this.taken.workflow, run: this.taken.run, key: input.key, takeOverFrom: input.takeOverFrom })),
      (cause) => new TasksCallFailed({ cause }),
    );
  }
}
