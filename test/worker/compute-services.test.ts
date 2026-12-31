/**
 * What a launcher machine gives the steps on its compute resource beyond files and tasks: the acceptance test the Open
 * Empires platform port asked for (2026-12-08), on the design that a step reaches each resource it declares through the
 * API of the connector that provides it (`Resources`), and uses what the machine itself holds (a toolchain on its image)
 * directly. A machine loads no services of the organization's: what the organization supplies is its connectors.
 *
 * It runs `runComputeWorker` over a fake organization, as `compute-worker.test.ts` does: no launcher, machine, Convex,
 * connector or compiler is involved.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Context, Effect, Exit, Option, pipe, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { Resources } from "../../src/definition/resources";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import { PLATFORM_VERSION } from "../../src/platform-version";
import { type ComputeWorkerEnvironment, runComputeWorker } from "../../worker/compute-worker";
import { QuietOrganization, takenFrom } from "./fakes";
import { type CompleteInput, type IResourceCalls, type TakeInput, type TakenStep, WorkflowPlatformClient } from "../../worker/platform-client";

/** A service only a step on another compute resource uses; the machine under test never has it. */
interface IBrowser {
  open(input: { readonly page: string }): Effect.fn.Return<{ readonly reached: number }>;
}
class Browser extends Context.Service<Browser, IBrowser>()("Browser") {}

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** The machine's own disk, where a step keeps the setup it makes once per machine (a Wine prefix per compiler). */
const machineDisk = resolve(import.meta.dir, `../.test-machine-${process.pid}`);
afterAll(() => rmSync(machineDisk, { recursive: true, force: true }));

/** How many times a run set the toolchain up: once per machine, however many runs the machine takes. */
const setups = { count: 0 };
/** Stands for running the compiler the machine's image holds, under the prefix set up on its disk. */
const compileOnThisMachine = (input: { readonly compiler: string; readonly source: string }) =>
  Effect.sync(() => {
    const prefix = resolve(machineDisk, `prefix-${sha256(input.compiler).slice(0, 12)}`);
    if (!existsSync(resolve(prefix, "ready"))) {
      setups.count += 1;
      mkdirSync(prefix, { recursive: true });
      writeFileSync(resolve(prefix, "ready"), "1");
    }
    return sha256(`${input.compiler}\n${input.source}`);
  });

const fixture = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "computeServicesFixture",
  task: TaskSchema.make({ fields: Schema.Struct({ source: Schema.String, digest: Schema.String }) }),
  endStates: ["compiled", "opened"],
  budgets: { agents: 0, cpu: 2 },
  resources: {
    compileMachines: { provider: "compute", type: "worker", permissions: ["run"] },
    browserMachines: { provider: "compute", type: "worker", permissions: ["run"] },
    // The licensed compiler, one of the project's inputs in an object store: a resource, read through its connector.
    inputs: { provider: "object-store", type: "object", permissions: ["read"] },
  },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    compile: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["compiled"],
      access: { ...Workflow.NO_ACCESS, resources: ["compileMachines", "inputs"], services: [Resources] },
      run: function* (task) {
        const answer = yield* (yield* Resources).call({ resource: "inputs", module: "objects", function: "get", args: { id: "msvc6/cl.exe" } });
        const fetched = yield* Schema.decodeUnknownEffect(Schema.Struct({ status: Schema.String, bytes: Schema.String }))(answer);
        if (fetched.status !== "found") return yield* Effect.fail(new Error(`the compiler could not be read: ${fetched.status}`));
        const digest = yield* compileOnThisMachine({ compiler: fetched.bytes, source: task.fields.source });
        return pipe(Workflow.outcome("compiled"), Workflow.withFields({ digest }));
      },
    }),
    open: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["opened"],
      access: { ...Workflow.NO_ACCESS, resources: ["browserMachines"], services: [Browser] },
      run: function* () {
        yield* (yield* Browser).open({ page: "/" });
        return Workflow.outcome("opened");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "compile" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "compile", endState: "compiled" }, to: { step: "open" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "open", endState: "opened" }, to: { end: "opened" } },
  ],
});

/** Hands out `tasks` in turn, then nothing; records every take, completion, failure and resource call. */
class FakeOrganization extends QuietOrganization {
  readonly takes: Array<ReadonlyArray<{ readonly workflow: string; readonly step: string }>> = [];
  readonly completions: Array<{ readonly endState: string; readonly maybeFields: Option.Option<unknown> }> = [];
  readonly failures: Array<string> = [];
  readonly resourceCallsMade: Array<unknown> = [];
  constructor(
    private readonly tasks: Array<TakenStep>,
    private readonly answersResourceCalls: boolean,
  ) {
    super();
  }
  override *takeNext(input: TakeInput) {
    this.takes.push(input.steps);
    return Option.fromUndefinedOr(this.tasks.shift());
  }
  override *complete(input: CompleteInput) {
    this.completions.push({ endState: input.endState, maybeFields: Option.fromUndefinedOr(input.fields) });
    return Option.none();
  }
  override *fail(input: { readonly error: string }) {
    this.failures.push(input.error);
  }
  override resourceCalls(): Option.Option<IResourceCalls> {
    if (!this.answersResourceCalls) return Option.none();
    const made = this.resourceCallsMade;
    return Option.some({
      *call(input) {
        made.push(input);
        return { status: "found", bytes: "cl.exe 12.00.8168" };
      },
    });
  }
}

const environment = (resource: string): ComputeWorkerEnvironment => ({
  JIVE_ORGANIZATION_URL: "https://unused.convex.cloud",
  JIVE_ORGANIZATION_SITE_URL: "http://127.0.0.1:1",
  JIVE_WORKER_MODULE: "workers",
  JIVE_ORG_SESSION_TOKEN: "jive_org_machine",
  JIVE_WORKER_ID: "compute:fixture/one",
  JIVE_WORKFLOW: "computeServicesFixture",
  JIVE_WORKFLOW_MODULE: "fixture-package/workflows",
  JIVE_COMPUTE_RESOURCE: resource,
  JIVE_COMPUTE_STEP: Option.some("compile"),
  JIVE_PLATFORM_VERSION: Option.some(PLATFORM_VERSION),
});

const taken = (input: { readonly run: string; readonly source: string }) =>
  takenFrom({
    run: input.run,
    workflow: "computeServicesFixture",
    step: "compile",
    task: { id: `task-${input.run}`, fields: { source: input.source, digest: "" }, files: [], notes: [] },
    resources: { inputs: { connection: "r2:1", provider: "object-store", type: "object", instance: "open-empires-inputs" } },
  });

const work = (organization: FakeOrganization) =>
  Effect.runPromiseExit(
    pipe(
      Effect.gen(() =>
        runComputeWorker({ environment: environment("compileMachines"), importWorkflowModule: async () => ({ computeServicesFixture: fixture }) }),
      ),
      Effect.provideService(WorkflowPlatformClient, organization),
      Effect.provide(FetchHttpClient.layer),
    ),
  );

describe("a compute worker on a machine of one compute resource", () => {
  test("runs that resource's steps: each reads its resource through the connector's API and uses the machine's toolchain, set up once", async () => {
    setups.count = 0;
    const organization = new FakeOrganization([taken({ run: "run-1", source: "int a;" }), taken({ run: "run-2", source: "int b;" })], true);
    expect(await work(organization)).toEqual(Exit.succeed(2));
    expect(organization.takes.every((steps) => JSON.stringify(steps) === JSON.stringify([{ workflow: "computeServicesFixture", step: "compile" }]))).toBe(true);
    expect(organization.completions).toEqual([
      { endState: "compiled", maybeFields: Option.some({ source: "int a;", digest: sha256("cl.exe 12.00.8168\nint a;") }) },
      { endState: "compiled", maybeFields: Option.some({ source: "int b;", digest: sha256("cl.exe 12.00.8168\nint b;") }) },
    ]);
    expect(organization.resourceCallsMade).toEqual(
      ["run-1", "run-2"].map((run) => ({ run, resource: "inputs", module: "objects", function: "get", args: { id: "msvc6/cl.exe" } })),
    );
    expect(setups.count).toBe(1);
  });

  test("refuses to start, before taking any task, when its own step uses what the machine can't give it", async () => {
    // The organization's server has no resource call, so `Resources`, which `compile` lists, can't be given.
    const organization = new FakeOrganization([taken({ run: "run-1", source: "int a;" })], false);
    const exit = await work(organization);
    expect(Exit.isFailure(exit) && String(exit.cause).includes("the step uses Resources, which the worker was not given")).toBe(true);
    expect(organization.takes).toEqual([]);
  });

  test("starts when only a step on another compute resource uses a service the machine lacks", async () => {
    // `open` uses Browser on browserMachines; this machine serves compileMachines and has no Browser.
    const organization = new FakeOrganization([taken({ run: "run-1", source: "int a;" })], true);
    expect(await work(organization)).toEqual(Exit.succeed(1));
    expect(organization.failures).toEqual([]);
  });
});
