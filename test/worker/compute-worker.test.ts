import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Option, pipe, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { FileStore } from "../../src/definition/file-store";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import { PLATFORM_VERSION } from "../../src/platform-version";
import { type ComputeWorkerEnvironment, runComputeWorker, WorkerRouteFileStore } from "../../worker/compute-worker";
import { processUserId } from "../../worker/git-workspace";
import { QuietOrganization, takenFrom } from "./fakes";
import { type CompleteInput, type TakeInput, type TakenStep, WorkflowPlatformClient } from "../../worker/platform-client";
import { entryOf } from "../present";

const checked = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "checked",
  task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 2 },
  resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    onMachine: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      access: { ...Workflow.NO_ACCESS, resources: ["machines"], services: [FileStore] },
      run: function* (input) {
        const store = yield* FileStore;
        const file = yield* store.write({ name: "result.txt", bytes: new TextEncoder().encode(`n=${input.fields.n}`) });
        return pipe(Workflow.outcome("done"), Workflow.withFiles([]), Workflow.withNote(`stored ${file.ref}`));
      },
    }),
    elsewhere: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      run: function* () {
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "onMachine" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "onMachine", endState: "done" }, to: { step: "elsewhere" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "elsewhere", endState: "done" }, to: { end: "done" } },
  ],
});

/** A platform that hands out `tasks` in turn, then nothing, recording each take's steps and each completion's note. */
class FakePlatform extends QuietOrganization {
  readonly takes: Array<ReadonlyArray<{ readonly workflow: string; readonly step: string }>> = [];
  readonly notes: Array<Option.Option<string>> = [];
  constructor(private readonly tasks: Array<TakenStep>) {
    super();
  }
  override *takeNext(input: TakeInput) {
    this.takes.push(input.steps);
    return Option.fromUndefinedOr(this.tasks.shift());
  }
  override *complete(input: CompleteInput) {
    this.notes.push(Option.fromUndefinedOr(input.note));
    return Option.none();
  }
}

const environment = (site: string): ComputeWorkerEnvironment => ({
  JIVE_ORGANIZATION_URL: "https://unused.convex.cloud",
  JIVE_ORGANIZATION_SITE_URL: site,
  JIVE_WORKER_MODULE: "workers",
  JIVE_ORG_SESSION_TOKEN: "jive_org_machine",
  JIVE_WORKER_ID: "compute:checks/one",
  JIVE_WORKFLOW: "checked",
  JIVE_WORKFLOW_MODULE: "checked-package/workflows",
  JIVE_COMPUTE_RESOURCE: "machines",
  JIVE_COMPUTE_STEP: Option.some("onMachine"),
  JIVE_PLATFORM_VERSION: Option.some(PLATFORM_VERSION),
});

/** The organization's file routes on 127.0.0.1: they keep what a run posts, under the run, for the right token only. */
const fakeOrganizationSite = () => {
  const kept = new Map<string, Uint8Array>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const isWorker = Option.contains(Option.fromNullOr(request.headers.get("authorization")), "Bearer jive_org_machine");
      if (url.pathname !== "/worker/files" || !isWorker) return new Response("", { status: 401 });
      const named = (name: string) => Option.getOrElse(Option.fromNullOr(url.searchParams.get(name)), () => "");
      if (request.method === "POST") {
        const file = { name: named("name"), ref: `${named("run")}/${named("name")}` };
        kept.set(file.ref, new Uint8Array(await request.arrayBuffer()));
        return Response.json(file);
      }
      const maybeRef = Option.liftPredicate(named("ref"), (ref) => ref.startsWith(`${named("run")}/`));
      return Option.match(
        Option.flatMap(maybeRef, (ref) => Option.fromUndefinedOr(kept.get(ref))),
        {
          onNone: () => new Response("", { status: 404 }),
          onSome: (bytes) => new Response(bytes),
        },
      );
    },
  });
  return { site: server.url.origin, kept, stop: () => server.stop(true) };
};

const work = (input: { readonly platform: FakePlatform; readonly environment: ComputeWorkerEnvironment; readonly exports: Record<string, unknown> }) =>
  Effect.runPromiseExit(
    pipe(
      Effect.gen(() => runComputeWorker({ environment: input.environment, importWorkflowModule: async () => input.exports })),
      Effect.provideService(WorkflowPlatformClient, input.platform),
      Effect.provide(FetchHttpClient.layer),
    ),
  );

describe("a compute worker", () => {
  test("takes only the steps on its compute resource, keeps each run's files under that run, and stops when none is left", async () => {
    const site = fakeOrganizationSite();
    try {
      const platform = new FakePlatform([
        takenFrom({ run: "run-1", workflow: "checked", step: "onMachine", task: { id: "task-1", fields: { n: 1 }, files: [], notes: [] } }),
        takenFrom({ run: "run-2", workflow: "checked", step: "onMachine", task: { id: "task-2", fields: { n: 2 }, files: [], notes: [] } }),
      ]);
      const exit = await work({ platform, environment: environment(site.site), exports: { anything: checked, other: 1 } });
      expect(exit).toEqual(Exit.succeed(2));
      expect(platform.takes.every((steps) => JSON.stringify(steps) === JSON.stringify([{ workflow: "checked", step: "onMachine" }]))).toBe(true);
      expect(platform.notes).toEqual([Option.some("stored run-1/result.txt"), Option.some("stored run-2/result.txt")]);
      expect(new TextDecoder().decode(entryOf(site.kept, "run-2/result.txt"))).toBe("n=2");
    } finally {
      await site.stop();
    }
  });

  test.each([
    { name: "a module without the workflow", exports: { other: 1 }, resource: "machines", reason: "exports no workflow named checked" },
    { name: "a resource no step uses", exports: { checked }, resource: "nothing", reason: "no step of checked uses the compute resource nothing" },
  ])("refuses to start with $name", async ({ exports, resource, reason }) => {
    const platform = new FakePlatform([]);
    const exit = await work({ platform, environment: { ...environment("http://127.0.0.1:1"), JIVE_COMPUTE_RESOURCE: resource }, exports });
    expect(Exit.isFailure(exit) && String(exit.cause).includes(reason)).toBe(true);
    expect(platform.takes).toEqual([]);
  });

  test.each([
    {
      name: "another platform version than its organization's server",
      maybeServer: Option.some("0.0.1"),
      reason: `it runs @jive-sh/workflow-platform ${PLATFORM_VERSION}, but its organization's server runs 0.0.1`,
    },
    {
      name: "a server that doesn't say its platform version",
      maybeServer: Option.none(),
      reason: `it runs @jive-sh/workflow-platform ${PLATFORM_VERSION}, but its organization's server runs a version before 6.3.0`,
    },
  ])("takes nothing and says why when it runs $name", async ({ maybeServer, reason }) => {
    const platform = new FakePlatform([
      takenFrom({ run: "run-1", workflow: "checked", step: "onMachine", task: { id: "task-1", fields: { n: 1 }, files: [], notes: [] } }),
    ]);
    const exit = await work({ platform, environment: { ...environment("http://127.0.0.1:1"), JIVE_PLATFORM_VERSION: maybeServer }, exports: { checked } });
    expect(Exit.isFailure(exit) && String(exit.cause).includes(`this compute worker can't start: ${reason}`)).toBe(true);
    expect(platform.takes).toEqual([]);
  });

  /** Root may write any directory, so no mode keeps a worker that runs as root out of its mirrors mount. */
  const isRoot = Option.contains(processUserId(), 0);

  test.skipIf(isRoot)("takes nothing and names the mount when its user may not write the mount that holds its step's git mirrors", async () => {
    const mirrors = mkdtempSync(join(tmpdir(), "jive-mirrors-"));
    chmodSync(mirrors, 0o555);
    try {
      const mirrored = Workflow.make({
        ...Workflow.WORKFLOW_DEFAULTS,
        name: "mirrored",
        task: TaskSchema.make({ fields: Schema.Struct({}) }),
        endStates: ["done"],
        budgets: { agents: 0, cpu: 1 },
        resources: {
          machines: { provider: "compute", type: "worker", permissions: ["run"] },
          mirrors: { provider: "compute", type: "filesystem", permissions: ["mount"] },
          source: { provider: "git-host", type: "repository", permissions: ["read"] },
        },
        events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
        steps: (step) => ({
          build: step.code({
            ...Workflow.STEP_DEFAULTS,
            maybeMachine: Option.some({
              image: "registry.example.org/repo-tools:1",
              command: ["bun", "run-worker.ts"],
              cpus: 1,
              memoryGib: 1,
              timeoutSeconds: 600,
              network: { kind: "internet" },
              filesystems: [{ filesystem: "mirrors", path: mirrors }],
              gitMirrors: "mirrors",
            }),
            access: { ...Workflow.NO_ACCESS, resources: ["machines", "mirrors", "source"] },
            endStates: ["done"],
            run: function* () {
              return Workflow.outcome("done");
            },
          }),
        }),
        lines: [
          { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "build" } },
          { ...Workflow.LINE_DEFAULTS, from: { step: "build", endState: "done" }, to: { end: "done" } },
        ],
      });
      const task = takenFrom({ run: "run-1", workflow: "mirrored", step: "build", task: { id: "task-1", fields: {}, files: [], notes: [] } });
      const platform = new FakePlatform([task]);
      const exit = await work({
        platform,
        environment: { ...environment("http://127.0.0.1:1"), JIVE_WORKFLOW: "mirrored", JIVE_COMPUTE_STEP: Option.some("build") },
        exports: { mirrored },
      });
      expect(Exit.isFailure(exit) ? String(exit.cause) : "").toContain(
        `this compute worker can't start: its step keeps git mirrors (gitMirrors), but user ${Option.getOrThrow(processUserId())} may not write ${mirrors}, where the mirrors are kept (EACCES)`,
      );
      expect(platform.takes).toEqual([]);
    } finally {
      chmodSync(mirrors, 0o755);
      rmSync(mirrors, { recursive: true, force: true });
    }
  });
});

describe("WorkerRouteFileStore", () => {
  test("reads back what it wrote for its run, and fails on a file of another run", async () => {
    const site = fakeOrganizationSite();
    try {
      const both = await Effect.runPromise(
        pipe(
          Effect.gen(function* () {
            const http = yield* HttpClient.HttpClient;
            const mine = new WorkerRouteFileStore(http, site.site, "jive_org_machine", "run-a");
            const theirs = new WorkerRouteFileStore(http, site.site, "jive_org_machine", "run-b");
            const file = yield* Effect.gen(() => mine.write({ name: "a.txt", bytes: new TextEncoder().encode("hello") }));
            const read = yield* Effect.gen(() => mine.read(file));
            const other = yield* Effect.result(Effect.gen(() => theirs.read(file)));
            return { file, read: new TextDecoder().decode(read), otherFailed: other._tag === "Failure" };
          }),
          Effect.provide(FetchHttpClient.layer),
        ),
      );
      expect(both).toEqual({ file: { name: "a.txt", ref: "run-a/a.txt" }, read: "hello", otherFailed: true });
    } finally {
      await site.stop();
    }
  });
});
