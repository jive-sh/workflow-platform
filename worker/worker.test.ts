import { describe, expect, test } from "bun:test"
import { Effect, Option, pipe, Schema } from "effect"
import { AgentRunFailed, AgentRunner, type IAgentRunner } from "../src/definition/agent-runner"
import { FileStore, FileStoreError } from "../src/definition/file-store"
import { Resources } from "../src/definition/resources"
import * as TaskSchema from "../src/definition/task-schema"
import * as Workflow from "../src/definition/workflow"
import { OutsideServiceUnavailable } from "../src/definition/outside-service"
import { noSpend, type OutsideFailure, problemsOf, type StepMeasurements, type TaskFile } from "../src/graph"
import { type IResourceCalls, type IWorkflowPlatformClient, PlatformCallFailed, type TakenStep, type TakeInput, type WorkflowBudgets, WorkflowPlatformClient } from "./platform-client"
import { admittedSteps, workOnce, type WorkerOptions } from "./worker"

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
  readonly requests: TakeInput[] = []
  readonly calls: Array<string> = []
  readonly failures: Array<string> = []
  /** The outside failure each reported failure carried, or undefined for one it didn't. */
  readonly outsides: Array<OutsideFailure | undefined> = []
  readonly takes: Array<ReadonlyArray<{ readonly workflow: string; readonly step: string }>> = []
  /** How many heartbeats time out first, as a loaded backend's did (2026-11-29). */
  heartbeatsFailing = 0
  heartbeats = 0
  constructor(
    private readonly answers: { readonly complete: boolean; readonly fail: boolean },
    private readonly budgetsRead: Option.Option<WorkflowBudgets> | "fails" = Option.none(),
  ) {}
  *budgets() {
    if (this.budgetsRead === "fails") return yield* Effect.fail(timedOut("budgets"))
    return this.budgetsRead
  }
  handsOut: TakenStep = taken;
  *take(input: TakeInput) {
    this.requests.push(input)
    this.takes.push(input.steps)
    return this.handsOut
  }
  *complete() {
    this.calls.push("complete")
    if (!this.answers.complete) return yield* Effect.fail(timedOut("complete"))
  }
  *fail(input: { readonly error: string; readonly measurements: StepMeasurements; readonly outside?: OutsideFailure }) {
    this.calls.push("fail")
    this.failures.push(input.error)
    this.outsides.push(input.outside)
    if (!this.answers.fail) return yield* Effect.fail(timedOut("fail"))
  }
  *heartbeat() {
    this.heartbeats += 1
    if (this.heartbeats <= this.heartbeatsFailing) return yield* Effect.fail(timedOut("heartbeat"))
  }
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

describe("a step an outside service failed", () => {
  /** `counted` with a step whose run fails with `error`. */
  const failingWith = (error: unknown) => ({
    ...counted,
    runnableSteps: { count: { kind: "code" as const, endStates: ["done"], access: { services: [] }, run: function* () { return yield* Effect.fail(error) } } },
  })
  /** What the worker reported for a run of the step failing with `error`. */
  const reportedFor = async (error: unknown) => {
    const platform = new FakePlatform({ complete: true, fail: true })
    const result = await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ worker: "w", workflows: [failingWith(error)], leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    )
    return { result, calls: platform.calls, outsides: platform.outsides }
  }

  test.each([
    {
      name: "with the time the service stated",
      error: new OutsideServiceUnavailable({ service: "claude", reason: "You've hit your weekly limit", retryAt: Option.some(1_796_000_000_000) }),
      outside: { service: "claude", reason: "You've hit your weekly limit", retryAt: 1_796_000_000_000 },
    },
    {
      name: "with no time stated",
      error: new OutsideServiceUnavailable({ service: "jev", reason: "429 Too Many Requests", retryAt: Option.none() }),
      outside: { service: "jev", reason: "429 Too Many Requests" },
    },
    {
      name: "made from another copy of the class, as a step importing the package's bundle makes it",
      error: { _tag: "OutsideServiceUnavailable", service: "jev", reason: "overloaded", retryAt: Option.none() },
      outside: { service: "jev", reason: "overloaded" },
    },
  ])("is reported as an outside failure $name", async ({ error, outside }) => {
    const reported = await reportedFor(error)
    expect(reported.result).toEqual({ _tag: "Ran", taken, outcome: "failed" })
    expect(reported.calls).toEqual(["fail"])
    expect(reported.outsides).toEqual([outside])
  })

  test("any other failure is reported without one", async () => {
    expect((await reportedFor(new AgentRunFailed({ cause: "the draft did not parse" }))).outsides).toEqual([undefined])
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
    expect(admittedSteps({ steps, workflows: [counted], maybeBudgets: Option.some([{ workflow: "counted", budgets: { agents: 1, cpu: 0 } }, { workflow: "other", budgets: null }]) })).toEqual([{ workflow: "other", step: "think" }])
  })
})

const generation = { provider: "agentic", type: "generative-inference", permissions: ["generate"] } as const
const drafting = {
  resources: { primary: generation },
  modelGroups: { drafting: { kind: "agent", choices: [{ resource: "primary", model: "writer" }] } },
} as const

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
      ...drafting,
      task: TaskSchema.make({ fields: Schema.Struct({}) }),
      endStates: ["done"],
      budgets: { agents: 1, cpu: 1 },
      events: { arrive: { kind: "task" } },
      steps: (step) => ({
        think: step.agent({ modelGroup: "drafting", endStates: ["done"], access: { services: [AgentRunner] }, run: asksForAgents }),
        // @ts-expect-error the step lists no services, so its run may not use the agent runner
        guess: step.agent({ modelGroup: "drafting", endStates: ["done"], run: asksForAgents }),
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
      { step: "think", access: { services: ["AgentRunner"], resources: ["primary"] } },
      { step: "guess", access: { services: [], resources: ["primary"] } },
      { step: "write", access: { services: ["FileStore"] } },
    ])
  })

  test("a worker given a step whose service it lacks refuses to start, naming the step and the service", async () => {
    const thinking = Workflow.make({
      name: "thinking",
      ...drafting,
      task: TaskSchema.make({ fields: Schema.Struct({}) }),
      endStates: ["done"],
      budgets: { agents: 1, cpu: 0 },
      events: { arrive: { kind: "task" } },
      steps: (step) => ({ think: step.agent({ modelGroup: "drafting", endStates: ["done"], access: { services: [AgentRunner] }, run: asksForAgents }) }),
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

  /** A workflow whose items arrive by a task event with a required `item`, and whose timer names its turn's `item`. */
  const itemsAndTicks = (turn: Record<string, unknown>) => {
    const Item = TaskSchema.make({ fields: Schema.Struct({ item: Schema.String, n: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))) }) })
    return {
      Item,
      workflow: Workflow.make({
        name: "itemsAndTicks",
        task: Item,
        endStates: ["done"],
        budgets: { agents: 0, cpu: 1 },
        events: { arrive: { kind: "task" }, tick: { kind: "timer", everyMs: 1000, fields: turn } },
        steps: (step) => ({ count: step.code({ endStates: ["done"], run: function* () { return { endState: "done" as const } } }) }),
        lines: [
          { from: { event: "arrive" }, to: { step: "count" } },
          { from: { event: "tick" }, to: { step: "count" } },
          { from: { step: "count", endState: "done" }, to: { end: "done" } },
        ],
      }),
    }
  }

  test("a workflow's description goes into its graph, and a workflow with none has no description key, so its version stays", () => {
    const Count = TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))) }) })
    const described = Workflow.make({ name: "ticking", task: Count, endStates: ["done"], budgets: { agents: 0, cpu: 1 }, description: "Counts once a second.",
      events: { tick: { kind: "timer", everyMs: 1000 } },
      steps: (step) => ({ count: step.code({ endStates: ["done"], run: function* () { return { endState: "done" as const } } }) }),
      lines: [{ from: { event: "tick" }, to: { step: "count" } }, { from: { step: "count", endState: "done" }, to: { end: "done" } }] })
    expect(described.graph.description).toBe("Counts once a second.")
    expect(problemsOf(described.graph)).toEqual([])
    expect("description" in ticking(Count).graph).toBe(false)
  })

  test("a timer names its turn task's fields, so the task schema keeps refusing an item without its required field", () => {
    const { Item, workflow } = itemsAndTicks({ item: "turn" })
    expect(workflow.graph.events).toEqual([{ id: "arrive", kind: "task" }, { id: "tick", kind: "timer", everyMs: 1000, fields: { item: "turn", n: 0 } }])
    expect(problemsOf(workflow.graph)).toEqual([])
    expect(() => Schema.decodeUnknownSync(Item.fields)({})).toThrow()
  })

  test.each([
    { name: "leaves out a field with no default", turn: {}, problem: "Missing key" },
    { name: "names a field the task schema doesn't have", turn: { item: "turn", itme: "typo" }, problem: "itme" },
  ])("a timer whose named turn fields $name is refused, saying so", ({ turn, problem }) => {
    const problems = problemsOf(itemsAndTicks(turn).workflow.graph).join("\n")
    expect(problems).toContain("timer event tick cannot start a turn: its task schema cannot make a task from the fields the timer names")
    expect(problems).toContain(problem)
  })
})

describe("a heartbeat the platform fails once", () => {
  const slow = Workflow.make({
    name: "counted",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { kind: "task" } },
    steps: (step) => ({
      count: step.code({
        endStates: ["done"],
        run: function* () {
          yield* Effect.sleep("1200 millis")
          return { endState: "done" as const }
        },
      }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "count" } },
      { from: { step: "count", endState: "done" }, to: { end: "done" } },
    ],
  })


  test("is tried again, and the run goes on to complete", async () => {
    const platform = new FakePlatform({ complete: true, fail: true })
    platform.heartbeatsFailing = 2
    const result = await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ worker: "w", workflows: [slow], leaseMs: 300 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    )
    expect(result).toEqual({ _tag: "Ran", taken, outcome: "completed" })
    expect(platform.calls).toEqual(["complete"])
    expect(platform.heartbeats).toBeGreaterThan(2)
  })
})

describe("heartbeats in their own thread", () => {
  const holding = Workflow.make({
    name: "counted",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { kind: "task" } },
    steps: (step) => ({
      count: step.code({
        endStates: ["done"],
        // Holds the worker's thread for four leases, as decomp's synchronous database scans held it (2026-11-29).
        run: function* () {
          const until = Date.now() + 1_200
          while (Date.now() < until) {}
          return { endState: "done" as const }
        },
      }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "count" } },
      { from: { step: "count", endState: "done" }, to: { end: "done" } },
    ],
  })

  /** A fake platform whose heartbeats go to a deployment, so the worker sends them from the heartbeat thread. */
  class Deployed extends FakePlatform {
    constructor(private readonly url: string) {
      super({ complete: true, fail: true })
    }
    heartbeatTarget() {
      return Option.some({ url: this.url, heartbeat: "workforce:heartbeat" })
    }
  }

  test("a step holding the worker's thread past its lease keeps the lease: heartbeats arrive meanwhile", async () => {
    const deployment = new Worker(new URL("./fake-deployment-thread.ts", import.meta.url).href)
    const message = <A>() => new Promise<A>((resolve) => (deployment.onmessage = (event) => resolve(event.data as A)))
    const { url } = await message<{ readonly url: string }>()
    const result = await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ worker: "w", workflows: [holding], leaseMs: 300 })),
        Effect.provideService(WorkflowPlatformClient, new Deployed(url)),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    )
    const times = message<{ readonly arrived: ReadonlyArray<{ readonly path: string; readonly at: number }> }>()
    deployment.postMessage("times")
    const beats = (await times).arrived.filter((a) => a.path === "workforce:heartbeat").map((a) => a.at)
    deployment.terminate()
    expect(result).toEqual({ _tag: "Ran", taken, outcome: "completed" })
    // While the step held the thread for 1.2 s, a heartbeat came every third of the 300 ms lease: never a gap the lease
    // didn't cover.
    expect(beats.length).toBeGreaterThanOrEqual(8)
    const gaps = beats.slice(1).map((at, i) => at - beats[i]!)
    expect(Math.max(...gaps)).toBeLessThan(300)
  })
})

describe("a step's bound resources", () => {
  const bound = { connection: "connection-1", provider: "git-host", type: "repository", instance: "jive-sh/docs" }
  const given: Array<unknown> = []
  const reading = Workflow.make({
    name: "counted",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    resources: { source: { provider: "git-host", type: "repository" } },
    events: { arrive: { kind: "task" } },
    steps: (step) => ({
      count: step.code({
        endStates: ["done"],
        access: { resources: ["source"] },
        run: function* (input) {
          given.push(input.resources)
          return { endState: "done" as const }
        },
      }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "count" } },
      { from: { step: "count", endState: "done" }, to: { end: "done" } },
    ],
  })
  const runWith = (handsOut: TakenStep) => {
    const platform = new FakePlatform({ complete: true, fail: true })
    platform.handsOut = handsOut
    return Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ worker: "w", workflows: [reading], leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    )
  }

  test("reach its run as take gave them, and a take with none gives it none", async () => {
    expect(await runWith({ ...taken, resources: { source: bound } })).toMatchObject({ outcome: "completed" })
    expect(await runWith(taken)).toMatchObject({ outcome: "completed" })
    expect(given).toEqual([{ source: bound }, undefined])
  })
})

describe("a worker narrowed to some steps", () => {
  const asksForAgents = function* () {
    const agents = yield* AgentRunner
    yield* agents.run({ prompt: "hello", files: [] })
    return { endState: "done" as const }
  }
  const split = Workflow.make({
    ...drafting,
    name: "counted",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 1, cpu: 1 },
    events: { arrive: { kind: "task" } },
    steps: (step) => ({
      count: step.code({ endStates: ["done"], run: function* () { return { endState: "done" as const } } }),
      think: step.agent({ modelGroup: "drafting", endStates: ["done"], access: { services: [AgentRunner] }, run: asksForAgents }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "count" } },
      { from: { step: "count", endState: "done" }, to: { step: "think" } },
      { from: { step: "think", endState: "done" }, to: { end: "done" } },
    ],
  })
  const workOn = (steps: ReadonlyArray<{ readonly workflow: string; readonly step: string }>) => {
    const platform = new FakePlatform({ complete: true, fail: true })
    return Effect.runPromiseExit(
      // @ts-expect-error the worker holds no agent runner, which only a step it may not take lists
      pipe(
        Effect.gen(() => workOnce({ worker: "w", workflows: [split], steps, leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    )
  }

  test("starts without a service that only a step it never takes lists", async () => {
    const exit = await workOn([{ workflow: "counted", step: "count" }])
    expect(exit._tag).toBe("Success")
  })

  test("refuses to start without a service that one of its own steps lists", async () => {
    const exit = await workOn([{ workflow: "counted", step: "think" }])
    expect(String(exit)).toContain("this worker cannot run step think of counted: the step uses AgentRunner, which the worker was not given")
  })
})

describe("a step's resource calls", () => {
  /** A platform whose organization answers each resource call with what it was asked, recording it. */
  class ResourcePlatform extends FakePlatform {
    readonly resourceCallsMade: Array<unknown> = []
    resourceCalls() {
      const made = this.resourceCallsMade
      const calls: IResourceCalls = {
        *call(input) {
          made.push(input)
          return { status: "found", resource: { id: input.args["id"] } }
        },
      }
      return Option.some(calls)
    }
  }
  const answers: Array<unknown> = []
  const calling = Workflow.make({
    name: "counted",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    resources: { source: { provider: "git-host", type: "repository", permissions: ["read"] } },
    events: { arrive: { kind: "task" } },
    steps: (step) => ({
      count: step.code({
        endStates: ["done"],
        access: { services: [Resources], resources: ["source"] },
        run: function* () {
          const resources = yield* Resources
          answers.push(yield* resources.call({ resource: "source", module: "repositories", function: "get", args: { id: "jive-sh/docs" } }))
          const undeclared = yield* Effect.result(Effect.gen(() => resources.call({ resource: "other", module: "repositories", function: "get" })))
          answers.push(undeclared._tag === "Failure" ? undeclared.failure.message : "answered")
          return { endState: "done" as const }
        },
      }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "count" } },
      { from: { step: "count", endState: "done" }, to: { end: "done" } },
    ],
  })

  test("go to the organization as the run's, for the resources its access lists only", async () => {
    const platform = new ResourcePlatform({ complete: true, fail: true })
    const result = await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ worker: "w", workflows: [calling], leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    )
    expect(result).toMatchObject({ outcome: "completed" })
    expect(platform.resourceCallsMade).toEqual([{ run: "run-1", resource: "source", module: "repositories", function: "get", args: { id: "jive-sh/docs" } }])
    expect(answers).toEqual([
      { status: "found", resource: { id: "jive-sh/docs" } },
      "the call repositories.get on resource other failed: step count does not list the resource other in its access",
    ])
  })

  test("a worker whose organization has no resource call refuses to start a step that makes them", async () => {
    const platform = new FakePlatform({ complete: true, fail: true })
    const exit = await Effect.runPromiseExit(
      pipe(
        Effect.gen(() => workOnce({ worker: "w", workflows: [calling], leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    )
    expect(String(exit)).toContain("this worker cannot run step count of counted: the step uses Resources, which the worker was not given")
    expect(platform.calls).toEqual([])
  })
})

describe("a step using prioritized inference resources", () => {
  const declaration = generation
  const modelChoice = { resource: "secondary", model: "writer", connector: "Backup" }
  const workflow = Workflow.make({
    name: "counted",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 1, cpu: 0 },
    resources: { primary: declaration, secondary: declaration, classify: { provider: "classifier", type: "classifier", permissions: ["classify"] } },
    modelGroups: {
      drafting: { kind: "agent", choices: [
        { resource: "primary", model: "writer" }, { resource: "secondary", model: "writer" },
      ] },
      checking: { kind: "decision", choices: [{ resource: "classify", model: "jev" }] },
    },
    events: { arrive: { kind: "task" } },
    steps: (step) => ({
      count: step.agent({
        modelGroup: "drafting",
        endStates: ["done"],
        access: { services: [AgentRunner], resources: ["primary", "classify", "secondary"] },
        run: function* () {
          const runner = yield* AgentRunner
          for (const prompt of ["draft", "revise"]) yield* runner.run({ prompt, files: [] })
          return { endState: "done" as const }
        },
      }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "count" } },
      { from: { step: "count", endState: "done" }, to: { end: "done" } },
    ],
  })
  const binding = { ...declaration, connection: "installation-2", instance: "resource-2" }

  const execute = async (selection: Partial<TakenStep>, modelOffers?: WorkerOptions["modelOffers"]) => {
    const calls: unknown[] = []
    const local: string[] = []
    class Connected extends FakePlatform {
      resourceCalls() {
        const api: IResourceCalls = { *call(input) { calls.push(input); return {} } }
        return Option.some(api)
      }
    }
    const platform = new Connected({ complete: true, fail: true })
    platform.handsOut = { ...taken, resources: { secondary: binding }, ...selection }
    const runner: IAgentRunner = {
      *run() { throw new Error("ambient runner called") },
      forResource(selected) {
        return { *run(input) {
          const generate = Effect.gen(() => selected.resources.call({
            resource: selected.resource, module: "inference", function: "generate",
            args: { id: selected.binding.instance, prompt: input.prompt, model: "adapter-default" },
          }))
          if (selected.binding.connection === "worker") {
            const attempt = yield* Effect.result(generate)
            if (attempt._tag === "Failure") local.push(`${selected.resource}/${selected.model}`)
          } else {
            yield* Effect.mapError(generate, (cause) => new AgentRunFailed({ cause }))
          }
          return { output: "reply", agent: "test", transcript: { name: "log", ref: "ref" }, stoppedAtTurnLimit: false, spend: noSpend }
        } }
      },
    }
    await Effect.runPromise(pipe(
      Effect.gen(() => workOnce({ worker: "w", workflows: [workflow], leaseMs: 60_000, ...(modelOffers && { modelOffers }) })),
      Effect.provideService(WorkflowPlatformClient, platform),
      Effect.provideService(FileStore, new UnusedFileStore()),
      Effect.provideService(AgentRunner, runner),
    ))
    return { calls, platform, local }
  }

  test("every inference request in a run uses the selected installed resource", async () => {
    const { calls, platform } = await execute({ modelChoice })
    expect(platform.calls).toEqual(["complete"])
    expect(platform.requests[0]?.modelGroups).toBe(true)
    expect(calls).toEqual(["draft", "revise"].map((prompt) => ({
      run: taken.run, resource: "secondary", module: "inference", function: "generate", args: { id: binding.instance, prompt, model: "writer" },
    })))
  })

  test("missing, unbound and classification selections refuse the step before its code runs", async () => {
    for (const selection of [
      {}, { modelResource: "secondary" }, { modelChoice, modelResource: "primary" },
      { modelChoice: { ...modelChoice, resource: "primary" } },
      { modelChoice: { ...modelChoice, model: "unknown" } },
      { modelChoice: { ...modelChoice, resource: "classify" } },
      { modelChoice: { ...modelChoice, resource: "undeclared" } },
      { modelChoice, resources: { secondary: { ...binding, type: "classifier" } } },
      { modelChoice, resources: { secondary: { ...binding, connection: "worker", instance: "writer" } } },
    ]) {
      const { calls, platform } = await execute(selection)
      expect(calls).toEqual([])
      expect(platform.failures).toHaveLength(1)
      expect(platform.failures[0]).toContain("bound inference resource")
    }
  })

  test("a device must offer both its selected writer and its additional classifier, and neither gives a remote grant", async () => {
    const resources = {
      secondary: { ...binding, connection: "worker", instance: "writer" },
      classify: { provider: "classifier", type: "classifier", connection: "worker", instance: "jev" },
    }
    const exhausted = { ...modelChoice, resource: "primary", connector: "First", available: false, plan: "Claude Max",
      windows: [{ window: "week", remainingPercent: 0, resetsAt: 1_800_000_000_000 }, { window: "5-hour", remainingPercent: 40 }] }
    const available = { ...modelChoice, available: true }
    const classify = { resource: "classify", connector: "Reviewer", model: "jev", available: true }
    const { platform, local, calls } = await execute({ modelChoice, resources }, function* () {
      return [
        { ...exhausted, privatePath: "/private/account" }, { ...available, plan: "person@example.org" }, classify,
        { ...available, resource: "another" }, { ...available, connector: "/private/account" },
      ]
    })
    expect(platform.requests[0]?.modelOffers).toEqual([exhausted, available, classify].map(offer => ({ ...offer, workflow: "counted" })))
    expect(platform.calls).toEqual(["complete"])
    expect(local).toEqual(["secondary/writer", "secondary/writer"])
    expect(calls).toEqual([])
    for (const offers of [[available], [{ ...available, available: false }, classify], [{ ...available, connector: "Other" }, classify]]) {
      const refused = await execute({ modelChoice, resources }, function* () { return offers })
      expect(refused.platform.calls).toEqual(["fail"])
      expect(refused.local).toEqual([])
      expect(refused.calls).toEqual([])
    }
  })
})

test("a decision can invoke only the chosen classifier, and a different bound model stops it before execution", async () => {
  const calls: unknown[] = []
  const seen: unknown[] = []
  const classifier = { provider: "classifier", type: "classifier", permissions: ["classify"] } as const
  const workflow = Workflow.make({
    name: taken.workflow, task: counted.task, budgets: { agents: 0, cpu: 1 }, endStates: ["done"],
    resources: { main: classifier, spare: classifier },
    modelGroups: { checking: { kind: "decision", choices: [{ resource: "main", model: "jev" }, { resource: "spare", model: "jev" }] } },
    events: { arrive: { kind: "task" } },
    steps: step => ({
      count: step.code({
        modelGroup: "checking", activity: { kind: "decision", title: "Check", description: "Review the result" },
        endStates: ["done"], access: { services: [Resources] },
        run: function* (input) {
          const api = yield* Resources
          seen.push({ choice: input.modelChoice, bindings: Object.keys(input.resources ?? {}) })
          const classify = (resource: string) => Effect.gen(() => api.call({ resource, module: "classifiers", function: "classify" }))
          yield* Effect.result(classify("main"))
          yield* classify(input.modelChoice!.resource)
          return { endState: "done" as const }
        },
      }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "count" } },
      { from: { step: "count", endState: "done" }, to: { end: "done" } },
    ],
  })
  class Connected extends FakePlatform {
    resourceCalls() {
      return Option.some<IResourceCalls>({ *call(input) { calls.push(input); return {} } })
    }
  }
  const choice = { resource: "spare", model: "jev", connector: "Reviewer" }
  for (const instance of ["different", "jev"]) {
    const platform = new Connected({ complete: true, fail: true })
    platform.handsOut = { ...taken, modelChoice: choice, resources: {
      main: { ...classifier, connection: "one", instance: "jev" }, spare: { ...classifier, connection: "two", instance },
    } }
    await Effect.runPromise(pipe(
      Effect.gen(() => workOnce({ worker: "w", workflows: [workflow], leaseMs: 60_000 })),
      Effect.provideService(WorkflowPlatformClient, platform), Effect.provideService(FileStore, new UnusedFileStore()),
    ))
    expect(platform.requests[0]?.modelGroups).toBe(true)
    expect(platform.calls).toEqual([instance === "jev" ? "complete" : "fail"])
  }
  expect(seen).toEqual([{ choice, bindings: ["spare"] }])
  expect(calls).toEqual([{ run: taken.run, resource: "spare", module: "classifiers", function: "classify", args: {} }])
})
