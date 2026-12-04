import { describe, expect, test } from "bun:test"
import { Effect, Exit, Option, pipe, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { FileStore } from "../src/definition/file-store"
import * as TaskSchema from "../src/definition/task-schema"
import * as Workflow from "../src/definition/workflow"
import { computeCheck } from "./compute-check"
import { type ComputeWorkerEnvironment, runComputeWorker, WorkerRouteFileStore } from "./compute-worker"
import { type IWorkflowPlatformClient, type TakenStep, WorkflowPlatformClient } from "./platform-client"

const checked = Workflow.make({
  name: "checked",
  task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 2 },
  resources: { machines: { provider: "compute", type: "worker" } },
  events: { arrive: { kind: "task" } },
  steps: (step) => ({
    onMachine: step.code({
      endStates: ["done"],
      access: { resources: ["machines"], services: [FileStore] },
      run: function* (input) {
        const store = yield* FileStore
        const file = yield* store.write({ name: "result.txt", bytes: new TextEncoder().encode(`n=${input.fields.n}`) })
        return { endState: "done" as const, files: [], note: `stored ${file.ref}` }
      },
    }),
    elsewhere: step.code({
      endStates: ["done"],
      run: function* () {
        return { endState: "done" as const }
      },
    }),
  }),
  lines: [
    { from: { event: "arrive" }, to: { step: "onMachine" } },
    { from: { step: "onMachine", endState: "done" }, to: { step: "elsewhere" } },
    { from: { step: "elsewhere", endState: "done" }, to: { end: "done" } },
  ],
})

/** A platform that hands out `tasks` in turn, then nothing, recording each take's steps and each completion's note. */
class FakePlatform implements IWorkflowPlatformClient {
  readonly takes: Array<ReadonlyArray<{ readonly workflow: string; readonly step: string }>> = []
  readonly notes: Array<string | undefined> = []
  constructor(private readonly tasks: Array<TakenStep>) {}
  *budgets() {
    return Option.none()
  }
  *take(input: { readonly steps: ReadonlyArray<{ readonly workflow: string; readonly step: string }> }) {
    this.takes.push(input.steps)
    return this.tasks.shift() ?? null
  }
  readonly completions: Array<{ readonly endState: string; readonly fields?: unknown; readonly files?: unknown }> = [];
  *complete(input: { readonly note?: string; readonly endState: string; readonly fields?: unknown; readonly files?: unknown }) {
    this.notes.push(input.note)
    this.completions.push({ endState: input.endState, fields: input.fields, files: input.files })
  }
  *fail() {}
  *heartbeat() {}
  *findTasks() {
    return []
  }
}

const environment = (site: string): ComputeWorkerEnvironment => ({
  JIVE_ORGANIZATION_URL: "https://unused.convex.cloud",
  JIVE_ORGANIZATION_SITE_URL: site,
  JIVE_WORKER_MODULE: "workers",
  JIVE_WORKER_TOKEN: "the-token",
  JIVE_WORKER_ID: "compute:checks/one",
  JIVE_WORKFLOW: "checked",
  JIVE_WORKFLOW_MODULE: "checked-package/workflows",
  JIVE_COMPUTE_RESOURCE: "machines",
})

/** The organization's file routes on 127.0.0.1: they keep what a run posts, under the run, for the right token only. */
const fakeOrganizationSite = () => {
  const kept = new Map<string, Uint8Array>()
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname !== "/worker/files" || request.headers.get("authorization") !== "Bearer the-token") return new Response(null, { status: 401 })
      const run = url.searchParams.get("run") ?? ""
      if (request.method === "POST") {
        const ref = `${run}/${url.searchParams.get("name")}`
        kept.set(ref, new Uint8Array(await request.arrayBuffer()))
        return Response.json({ name: url.searchParams.get("name"), ref })
      }
      const bytes = kept.get(url.searchParams.get("ref") ?? "")
      return bytes === undefined || !(url.searchParams.get("ref") ?? "").startsWith(`${run}/`) ? new Response(null, { status: 404 }) : new Response(bytes)
    },
  })
  return { site: `http://127.0.0.1:${server.port}`, kept, stop: () => server.stop(true) }
}

const work = (input: { readonly platform: FakePlatform; readonly environment: ComputeWorkerEnvironment; readonly exports: Record<string, unknown> }) =>
  Effect.runPromiseExit(
    pipe(
      Effect.gen(() => runComputeWorker({ environment: input.environment, importWorkflowModule: async () => input.exports })),
      Effect.provideService(WorkflowPlatformClient, input.platform),
      Effect.provide(FetchHttpClient.layer),
    ),
  )

describe("a compute worker", () => {
  test("takes only the steps on its compute resource, keeps each run's files under that run, and stops when none is left", async () => {
    const site = fakeOrganizationSite()
    try {
      const platform = new FakePlatform([
        { run: "run-1", workflow: "checked", step: "onMachine", task: { id: "task-1", fields: { n: 1 }, files: [], notes: [] } },
        { run: "run-2", workflow: "checked", step: "onMachine", task: { id: "task-2", fields: { n: 2 }, files: [], notes: [] } },
      ])
      const exit = await work({ platform, environment: environment(site.site), exports: { anything: checked, other: 1 } })
      expect(exit).toEqual(Exit.succeed(2))
      expect(platform.takes.every((steps) => JSON.stringify(steps) === JSON.stringify([{ workflow: "checked", step: "onMachine" }]))).toBe(true)
      expect(platform.notes).toEqual(["stored run-1/result.txt", "stored run-2/result.txt"])
      expect(new TextDecoder().decode(site.kept.get("run-2/result.txt"))).toBe("n=2")
    } finally {
      site.stop()
    }
  })

  test.each([
    { name: "a module without the workflow", exports: { other: 1 }, resource: "machines", reason: "exports no workflow named checked" },
    { name: "a resource no step uses", exports: { checked }, resource: "nothing", reason: "no step of checked uses the compute resource nothing" },
  ])("refuses to start with $name", async ({ exports, resource, reason }) => {
    const platform = new FakePlatform([])
    const exit = await work({ platform, environment: { ...environment("http://127.0.0.1:1"), JIVE_COMPUTE_RESOURCE: resource }, exports })
    expect(Exit.isFailure(exit) && String(exit.cause).includes(reason)).toBe(true)
    expect(platform.takes).toEqual([])
  })
})

describe("WorkerRouteFileStore", () => {
  test("reads back what it wrote for its run, and fails on a file of another run", async () => {
    const site = fakeOrganizationSite()
    try {
      const both = await Effect.runPromise(
        pipe(
          Effect.gen(function* () {
            const http = yield* HttpClient.HttpClient
            const mine = new WorkerRouteFileStore(http, site.site, "the-token", "run-a")
            const theirs = new WorkerRouteFileStore(http, site.site, "the-token", "run-b")
            const file = yield* Effect.gen(() => mine.write({ name: "a.txt", bytes: new TextEncoder().encode("hello") }))
            const read = yield* Effect.gen(() => mine.read(file))
            const other = yield* Effect.result(Effect.gen(() => theirs.read(file)))
            return { file, read: new TextDecoder().decode(read), otherFailed: other._tag === "Failure" }
          }),
          Effect.provide(FetchHttpClient.layer),
        ),
      )
      expect(both).toEqual({ file: { name: "a.txt", ref: "run-a/a.txt" }, read: "hello", otherFailed: true })
    } finally {
      site.stop()
    }
  })
})

describe("the compute check", () => {
  test("describes its machine, reads a file back from the organization, keeps machine.json on its task and ends checked", async () => {
    const site = fakeOrganizationSite()
    // The machine's environment names its worker, as the launcher sets it.
    process.env["JIVE_WORKER_ID"] = "checks/one"
    try {
      const platform = new FakePlatform([{ run: "run-9", workflow: "computeCheck", step: "onMachine", task: { id: "task-9", fields: {}, files: [], notes: [] } }])
      const exit = await work({ platform, environment: { ...environment(site.site), JIVE_WORKFLOW: "computeCheck" }, exports: { computeCheck } })
      expect(exit).toEqual(Exit.succeed(1))
      expect(platform.completions).toEqual([{ endState: "checked", fields: { machine: "checks/one" }, files: [{ name: "machine.json", ref: "run-9/machine.json" }] }])
      expect(JSON.parse(new TextDecoder().decode(site.kept.get("run-9/machine.json")))).toMatchObject({ cpus: expect.any(Number), bun: Bun.version })
      expect(site.kept.has("run-9/probe.json")).toBe(true)
    } finally {
      delete process.env["JIVE_WORKER_ID"]
      site.stop()
    }
  })
})
