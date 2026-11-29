import { describe, expect, test } from "bun:test"
import { Effect, Option, pipe, Schema } from "effect"
import { AgentRunFailed, AgentRunner } from "../src/definition/agent-runner"
import { FileStore, FileStoreError } from "../src/definition/file-store"
import * as TaskSchema from "../src/definition/task-schema"
import * as Workflow from "../src/definition/workflow"
import { problemsOf, type StepMeasurements, type TaskFile } from "../src/graph"
import { type IWorkflowPlatformClient, PlatformCallFailed, type TakenStep, type WorkflowBudgets, WorkflowPlatformClient } from "./platform-client"
import { admittedSteps, workOnce } from "./worker"

const counted = Workflow.make({
  name: "counted",
  task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { kind: "task" } },
  steps: (step) => ({
    count: step.code({
      endStates: ["done"],
      run: function* () {
        return { endState: "done" as const }
      },
    }),
  }),
  lines: [
    { from: { event: "arrive" }, to: { step: "count" } },
    { from: { step: "count", endState: "done" }, to: { end: "done" } },
  ],
})

const taken: TakenStep = { run: "run-1", workflow: "counted", step: "count", task: { id: "task-1", fields: { n: 1 }, files: [], notes: [] } }

const timedOut = (call: string) => new PlatformCallFailed({ call, cause: "Function execution timed out" })

/** A platform that hands out one task and answers each report as `answers` says, recording every call. */
class FakePlatform implements IWorkflowPlatformClient {
  readonly calls: Array<string> = []
  readonly failures: Array<string> = []
  readonly takes: Array<ReadonlyArray<{ readonly workflow: string; readonly step: string }>> = []
  constructor(
    private readonly answers: { readonly complete: boolean; readonly fail: boolean },
    private readonly budgetsRead: Option.Option<WorkflowBudgets> | "fails" = Option.none(),
  ) {}
  *budgets() {
    if (this.budgetsRead === "fails") return yield* Effect.fail(timedOut("budgets"))
    return this.budgetsRead
  }
  *take(input: { readonly steps: ReadonlyArray<{ readonly workflow: string; readonly step: string }> }) {
    this.takes.push(input.steps)
    return taken
  }
  *complete() {
    this.calls.push("complete")
    if (!this.answers.complete) return yield* Effect.fail(timedOut("complete"))
  }
  *fail(input: { readonly error: string; readonly measurements: StepMeasurements }) {
    this.calls.push("fail")
    this.failures.push(input.error)
    if (!this.answers.fail) return yield* Effect.fail(timedOut("fail"))
  }
  *heartbeat() {}
  *findTasks() {
    return []
  }
}

class UnusedFileStore {
  *write(input: { readonly name: string }): Effect.fn.Return<TaskFile, FileStoreError> {
    return yield* Effect.fail(new FileStoreError({ file: input.name, cause: "unused" }))
  }
  *read(file: TaskFile): Effect.fn.Return<Uint8Array, FileStoreError> {
    return yield* Effect.fail(new FileStoreError({ file: file.name, cause: "unused" }))
  }
}

const workWith = (platform: FakePlatform) =>
  Effect.runPromise(
    pipe(
      Effect.gen(() => workOnce({ worker: "w", workflows: [counted], leaseMs: 60_000 })),
      Effect.provideService(WorkflowPlatformClient, platform),
      Effect.provideService(FileStore, new UnusedFileStore()),
    ),
  )

describe("a worker reporting to a platform that times out", () => {
  test("a complete that keeps timing out is tried 5 times, then reported as the run's failure", async () => {
    const platform = new FakePlatform({ complete: false, fail: true })
    const result = await workWith(platform)
    expect(result).toEqual({ _tag: "Ran", taken, outcome: "failed" })
    expect(platform.calls).toEqual(["complete", "complete", "complete", "complete", "complete", "fail"])
    expect(platform.failures).toEqual(["its end state done could not be reported: complete failed: Function execution timed out"])
  })

  test("when the failure cannot be reported either, the run is left to its lease and the worker carries on", async () => {
    const platform = new FakePlatform({ complete: false, fail: false })
    const result = await workWith(platform)
    expect(result).toEqual({ _tag: "Ran", taken, outcome: "unreported" })
    expect(platform.calls.filter((call) => call === "fail")).toHaveLength(5)
  })
})

describe("asking take only where a budget can admit", () => {
  const budgetsOf = (cpu: number) => Option.some([{ workflow: "counted", budgets: { agents: 0, cpu } }])

  test("a workflow held at 0 is not asked about: the worker is idle without a take", async () => {
    const platform = new FakePlatform({ complete: true, fail: true }, budgetsOf(0))
    expect(await workWith(platform)).toEqual({ _tag: "Idle" })
    expect(platform.takes).toEqual([])
  })

  test("a workflow whose budget admits its step is asked about", async () => {
    const platform = new FakePlatform({ complete: true, fail: true }, budgetsOf(1))
    expect((await workWith(platform))._tag).toBe("Ran")
    expect(platform.takes).toEqual([[{ workflow: "counted", step: "count" }]])
  })

  test("with no budgets function, or a failed read, every step is asked about", async () => {
    for (const read of [Option.none<WorkflowBudgets>(), "fails" as const]) {
      const platform = new FakePlatform({ complete: true, fail: true }, read)
      expect((await workWith(platform))._tag).toBe("Ran")
      expect(platform.takes).toEqual([[{ workflow: "counted", step: "count" }]])
    }
  })

  test("an agent step is kept by the agents' budget, and an unregistered workflow keeps its steps", () => {
    const steps = [{ workflow: "counted", step: "count" }, { workflow: "other", step: "think" }]
    expect(admittedSteps({ steps, workflows: [counted], budgets: Option.some([{ workflow: "counted", budgets: { agents: 1, cpu: 0 } }, { workflow: "other", budgets: null }]) })).toEqual([{ workflow: "other", step: "think" }])
  })
})

describe("what a step may use", () => {
  /** A step that asks for the agent runner; whether it declared it decides whether it compiles and whether it gets it. */
  const asksForAgents = function* () {
    const agents = yield* AgentRunner
    yield* agents.run({ prompt: "hello", files: [] })
    return { endState: "done" as const }
  }
  const agentRunner = { *run() { return yield* Effect.fail(new AgentRunFailed({ cause: "no agents in this test" })) } }

  test("a step's run may require only the services its access lists", () => {
    const declared = Workflow.make({
      name: "declared",
      task: TaskSchema.make({ fields: Schema.Struct({}) }),
      endStates: ["done"],
      budgets: { agents: 1, cpu: 1 },
      events: { arrive: { kind: "task" } },
      steps: (step) => ({
        think: step.agent({ endStates: ["done"], access: { services: [AgentRunner] }, run: asksForAgents }),
        // @ts-expect-error the step lists no services, so its run may not use the agent runner
        guess: step.agent({ endStates: ["done"], run: asksForAgents }),
        // @ts-expect-error the step lists the file store, not the agent runner
        write: step.code({ endStates: ["done"], access: { services: [FileStore] }, run: asksForAgents }),
      }),
      lines: [
        { from: { event: "arrive" }, to: { step: "think" } },
        { from: { step: "think", endState: "done" }, to: { step: "guess" } },
        { from: { step: "guess", endState: "done" }, to: { step: "write" } },
        { from: { step: "write", endState: "done" }, to: { end: "done" } },
      ],
    })
    expect(declared.graph.steps.map((step) => ({ step: step.id, access: step.access }))).toEqual([
      { step: "think", access: { services: ["AgentRunner"] } },
      { step: "guess", access: { services: [] } },
      { step: "write", access: { services: ["FileStore"] } },
    ])
  })

  test("a worker given a step whose service it lacks refuses to start, naming the step and the service", async () => {
    const thinking = Workflow.make({
      name: "thinking",
      task: TaskSchema.make({ fields: Schema.Struct({}) }),
      endStates: ["done"],
      budgets: { agents: 1, cpu: 0 },
      events: { arrive: { kind: "task" } },
      steps: (step) => ({ think: step.agent({ endStates: ["done"], access: { services: [AgentRunner] }, run: asksForAgents }) }),
      lines: [
        { from: { event: "arrive" }, to: { step: "think" } },
        { from: { step: "think", endState: "done" }, to: { end: "done" } },
      ],
    })
    const platform = new FakePlatform({ complete: true, fail: true })
    const exit = await Effect.runPromiseExit(
      // @ts-expect-error the worker is not given the agent runner its workflow's step lists, which is what this test checks
      pipe(
        Effect.gen(() => workOnce({ worker: "w", workflows: [thinking], leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    )
    expect(String(exit)).toContain("this worker cannot run step think of thinking: the step uses AgentRunner, which the worker was not given")
    expect(platform.calls).toEqual([])
  })

  test("a run gets only the services its step lists, though the worker holds more", async () => {
    // Written by hand, without the builder that checks a run against its access: the step lists nothing but asks for
    // the agent runner, which the worker holds.
    const handWritten = { ...counted, runnableSteps: { count: { kind: "code" as const, endStates: ["done"], access: { services: [] }, run: asksForAgents } } }
    const platform = new FakePlatform({ complete: true, fail: true })
    await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ worker: "w", workflows: [handWritten], leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
        Effect.provideService(AgentRunner, agentRunner),
      ),
    )
    expect(platform.calls).toEqual(["fail"])
    expect(platform.failures[0]).toContain("AgentRunner")
    expect(platform.failures[0]).not.toContain("no agents in this test")
  })
})

describe("timer turns", () => {
  const ticking = (fields: TaskSchema.TaskSchema<any>) =>
    Workflow.make({
      name: "ticking",
      task: fields,
      endStates: ["done"],
      budgets: { agents: 0, cpu: 1 },
      events: { tick: { kind: "timer", everyMs: 1000 } },
      steps: (step) => ({ count: step.code({ endStates: ["done"], run: function* () { return { endState: "done" as const } } }) }),
      lines: [
        { from: { event: "tick" }, to: { step: "count" } },
        { from: { step: "count", endState: "done" }, to: { end: "done" } },
      ],
    })

  test("a timer's turn task is what the task schema decodes from {}", () => {
    const withDefaults = ticking(TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))) }) }))
    expect(withDefaults.graph.events).toEqual([{ id: "tick", kind: "timer", everyMs: 1000, fields: { n: 0 } }])
    expect(problemsOf(withDefaults.graph)).toEqual([])
  })

  test("a timer workflow whose task schema has a field with no default is refused, saying so", () => {
    const withoutDefaults = ticking(TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }))
    expect(problemsOf(withoutDefaults.graph).join("\n")).toContain("timer event tick cannot start a turn: its task schema cannot make a task from {}, so some field has no default")
  })
})
