import { afterEach, expect, setSystemTime, test } from "bun:test";
import { defineSchema, makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Record, Schema } from "effect";
import type { ComponentApi } from "../../component/_generated/component";
import { type DatabaseReader, query } from "../../component/_generated/server";
import schema from "../../component/schema";
import * as componentWorkflows from "../../component/workflows";
import {
  WORKER_ACCESS_DEFAULTS,
  computeLauncherTables,
  resourceTables,
  spendingLimitTables,
  workerFunctions,
  workerTables,
  workflowAdmissionTables,
} from "../../src";
import { modules } from "../component/modules";
import { found, nth } from "../present";
import { authorizeWorkerFor, sessionFor } from "../sessions";
import { workflowReferences } from "../worker-access/workflow-references";
import { functionsOf, graphOf, member, NULL, ORGANIZATION, RESOURCES, review, SERVER, type Server, tally } from "./workflow-server";

/**
 * What a waiting laptop's two calls between takes read of the platform (#67): `workers:reportModels` every two minutes and
 * `workers:budgets` before each of the five-minute timer turns it takes. Each read only a workflow's registration
 * summary, never its row and the graph in it, while `take` still reads the row. The session check is the organization's
 * and is left out of the count.
 */
const START = 1_000_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RENEWALS_A_DAY = DAY / (2 * MINUTE);
const TURNS_A_DAY = DAY / (5 * MINUTE);

afterEach(() => {
  setSystemTime();
});

/** One read of a workflow's component: its table, and how many documents and JSON characters it returned. */
interface Read {
  readonly table: string;
  readonly documents: number;
  readonly bytes: number;
}

/** Wraps a component's `db` reader to record each index read the two registration queries make. */
const recordReads = <Db extends DatabaseReader>(db: Db, reads: Array<Read>): Db => {
  const ends = new Set<string | symbol>(["first", "unique", "take", "collect"]);
  const record = (table: string, answer: unknown) => {
    const documents = Array.isArray(answer) ? answer : Option.toArray(Option.fromNullishOr(answer));
    reads.push({ table, documents: documents.length, bytes: documents.reduce((sum, document) => sum + JSON.stringify(document).length, 0) });
  };
  const wrapRange = (table: string, target: object): object =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value: unknown = Reflect.get(obj, prop, receiver);
        if (typeof value !== "function" || !ends.has(prop)) return value;
        return async (...args: ReadonlyArray<unknown>) => {
          const answer: unknown = await value.apply(obj, args);
          record(table, answer);
          return answer;
        };
      },
    });
  const wrapQuery = (table: string, target: object): object =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value: unknown = Reflect.get(obj, prop, receiver);
        if (prop !== "withIndex" || typeof value !== "function") return value;
        return (...args: ReadonlyArray<unknown>) => {
          const ranged: unknown = value.apply(obj, args);
          return Option.match(Option.fromNullishOr(ranged), {
            onNone: () => ranged,
            onSome: (present) => (typeof present === "object" ? wrapRange(table, present) : present),
          });
        };
      },
    });
  return new Proxy(db, {
    get(obj, prop, receiver) {
      if (prop !== "query") return Reflect.get(obj, prop, receiver);
      return (table: Parameters<Db["query"]>[0]) => wrapQuery(String(table), obj.query(table));
    },
  });
};

/** What a renewal reports: how much of the subscription is left, and the versions, where they aren't `review`'s registered one. */
interface Renewal {
  readonly remainingPercent: number;
  readonly maybePackageVersions: Option.Option<{ readonly [workflow: string]: string }>;
}

/**
 * A member's laptop serving `review`, on a server that also installs `tally`, whose components count every call of
 * `workflows.get` (the row, graph included) and `workflows.registrationSummary`, and what each read.
 */
const laptop = () => {
  const workflow = review.name;
  const choice = { resource: "opus", model: "big" };
  const server: Server = {
    ...SERVER,
    resources: { opus: Option.getOrThrow(Record.get(RESOURCES, choice.resource)) },
    lists: [choice.resource],
    workerModels: [choice.resource],
    groups: { writer: { kind: "agent", choices: [choice] } },
    maybeGroup: Option.some("writer"),
  };
  const graph = graphOf(server);
  const source = Option.getOrThrow(review.package);
  const sessionToken = sessionFor({
    subject: member.subject,
    organization: ORGANIZATION,
    issuer: "https://api.jive.sh",
    device: "device-1",
    deviceName: "laptop",
    purpose: "work",
    workflows: [workflow],
  });
  const workers = workerFunctions({
    ...WORKER_ACCESS_DEFAULTS,
    organization: ORGANIZATION,
    module: "workers",
    workflows: workflowReferences,
    maybeAuthorizeSession: Option.some(authorizeWorkerFor(workflow)),
    maybeWorkerWorkflows: Option.some({ work: [workflow], intake: [] }),
    maybeWorkerScopedPool: Option.none(),
    workerModelResources: { [workflow]: server.workerModels },
    requirePackageVersionFor: [workflow],
  });
  const calls: Array<string> = [];
  const reads: Array<Read> = [];
  const counted = {
    ...modules,
    "./workflows.ts": async () => ({
      ...componentWorkflows,
      get: query({
        args: { workflow: v.string() },
        handler: async (ctx, args) => {
          calls.push("get");
          const maybeRegistered = await componentWorkflows.readRegistered(recordReads(ctx.db, reads), args.workflow);
          if (Option.isNone(maybeRegistered)) return;
          return maybeRegistered.value;
        },
      }),
      registrationSummary: query({
        args: { workflow: v.string() },
        handler: async (ctx, args) => {
          calls.push("registrationSummary");
          const maybeSummary = await componentWorkflows.readRegistrationSummary(recordReads(ctx.db, reads), args.workflow);
          if (Option.isNone(maybeSummary)) return;
          return maybeSummary.value;
        },
      }),
    }),
  };
  const app = convexTest(defineSchema({ ...resourceTables, ...workerTables, ...computeLauncherTables, ...spendingLimitTables, ...workflowAdmissionTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/workers.ts": async () => workers,
    "./convex/workflows.ts": async () => functionsOf(server),
  });
  const component = app.registerComponent<ComponentApi>(workflow, schema, counted);
  app.registerComponent<ComponentApi>(tally.name, schema, counted);
  const offersAt = (remainingPercent: number) => [
    {
      ...choice,
      workflow,
      connector: "First",
      plan: "Claude Max",
      available: true,
      windows: [{ window: "Weekly", remainingPercent, resetsAt: 4_000_000 }],
    },
  ];
  const take = (remainingPercent: number) =>
    app.mutation(makeFunctionReference<"mutation">("workers:take"), {
      sessionToken,
      leaseMs: 120_000,
      steps: [{ workflow, step: "write" }],
      packageVersions: { [workflow]: source.version },
      modelGroups: true,
      modelPriority: true,
      modelOffers: offersAt(remainingPercent),
    });
  /** A renewal of this machine's report, for `review` at the version registered unless `maybePackageVersions` names others. */
  const renew = (input: Renewal) =>
    app.mutation(makeFunctionReference<"mutation">("workers:reportModels"), {
      sessionToken,
      packageVersions: Option.getOrElse(input.maybePackageVersions, () => ({ [workflow]: source.version })),
      modelOffers: offersAt(input.remainingPercent),
    });
  const budgets = () => app.query(makeFunctionReference<"query">("workers:budgets"), { sessionToken });
  const reports = () => app.run((ctx) => ctx.db.query("workerModelReports").withIndex("by_creation_time").take(16));
  /** What one call did: the component calls it made, and what they read, by table. */
  const measured = async (call: () => Promise<unknown>) => {
    calls.length = 0;
    reads.length = 0;
    const answer = await call();
    const byTable = (table: string) => reads.filter((read) => read.table === table);
    return {
      answer,
      calls: [...calls],
      rowsRead: byTable("workflows").reduce((sum, read) => sum + read.documents, 0),
      summariesRead: byTable("registrationSummaries").reduce((sum, read) => sum + read.documents, 0),
      bytes: reads.reduce((sum, read) => sum + read.bytes, 0),
    };
  };
  const registered = async () => {
    setSystemTime(new Date(START));
    await app.mutation(component.workflows.register, { graph, package: source });
    await app.finishAllScheduledFunctions(() => {});
    expect(await take(63)).toEqual(NULL);
  };
  return { app, component, workflow, source, take, renew, budgets, reports, measured, registered };
};

const Report = Schema.Struct({
  device: Schema.String,
  account: Schema.String,
  expiresAt: Schema.Number,
  offers: Schema.Array(Schema.Struct({ windows: Schema.Array(Schema.Struct({ remainingPercent: Schema.Number })) })),
});
const decodeReports = Schema.decodeUnknownSync(Schema.Array(Report));
const remainingOf = (reports: ReadonlyArray<typeof Report.Type>) =>
  reports.flatMap(({ offers }) => offers.flatMap(({ windows }) => windows.map(({ remainingPercent }) => remainingPercent)));

test("a renewal reads only the registration summary, and a take still reads the row", async () => {
  const f = laptop();
  await f.registered();
  setSystemTime(new Date(START + 2 * MINUTE));
  const renewal = await f.measured(() => f.renew({ remainingPercent: 63, maybePackageVersions: Option.none() }));
  expect(renewal).toMatchObject({ answer: { renewInMs: 2 * MINUTE }, calls: ["registrationSummary"], rowsRead: 0, summariesRead: 1 });
  const taken = await f.measured(() => f.take(63));
  expect(taken.calls).toContain("get");
  expect(taken.calls).not.toContain("registrationSummary");
});

test("budgets reads each installed workflow's registration summary, never a row, and answers the live budgets", async () => {
  const f = laptop();
  await f.registered();
  const before = await f.measured(() => f.budgets());
  // `tally` isn't registered: it has neither a summary nor a row to read.
  expect(before).toMatchObject({ calls: ["registrationSummary", "registrationSummary"], rowsRead: 0, summariesRead: 1 });
  expect(before.answer).toEqual([{ workflow: f.workflow, budgets: { agents: 1, cpu: 1 } }]);
  await f.app.mutation(f.component.workflows.setBudgets, { workflow: f.workflow, budgets: { agents: 0, cpu: 3 } });
  expect(await f.budgets()).toEqual([{ workflow: f.workflow, budgets: { agents: 0, cpu: 3 } }]);
});

test("a renewal is kept only for this device and account, for a workflow it may serve at the version registered", async () => {
  const f = laptop();
  await f.registered();
  const kept = nth(decodeReports(await f.reports()), 0);
  expect(kept).toMatchObject({ device: "device-1", account: member.subject });
  // Another version than the one registered: answered, and nothing is kept for it.
  setSystemTime(new Date(START + 2 * MINUTE));
  expect(await f.renew({ remainingPercent: 10, maybePackageVersions: Option.some({ [f.workflow]: "0.9.0" }) })).toEqual({ renewInMs: 2 * MINUTE });
  expect(decodeReports(await f.reports())).toEqual([kept]);
  // A workflow the session may not serve is refused outright.
  await expect(f.renew({ remainingPercent: 10, maybePackageVersions: Option.some({ [tally.name]: "1.0.0" }) })).rejects.toThrow();
  expect(remainingOf(decodeReports(await f.reports()))).toEqual([63]);
});

test("an unchanged renewal writes nothing until half its lifetime is left, and a change is written at once and lasts three minutes", async () => {
  const f = laptop();
  await f.registered();
  const first = nth(decodeReports(await f.reports()), 0);
  expect(first.expiresAt).toBe(START + 3 * MINUTE);
  setSystemTime(new Date(START + 10_000));
  await f.renew({ remainingPercent: 63, maybePackageVersions: Option.none() });
  expect(decodeReports(await f.reports())).toEqual([first]);
  setSystemTime(new Date(START + 90_000));
  await f.renew({ remainingPercent: 63, maybePackageVersions: Option.none() });
  expect(decodeReports(await f.reports()).map(({ expiresAt }) => expiresAt)).toEqual([START + 90_000 + 3 * MINUTE]);
  // Its subscription was used up meanwhile: the very next renewal says so, whatever is left of the last one's lifetime.
  setSystemTime(new Date(START + 100_000));
  await f.renew({ remainingPercent: 0, maybePackageVersions: Option.none() });
  const used = decodeReports(await f.reports());
  expect({ remaining: remainingOf(used), expiresAt: used.map(({ expiresAt }) => expiresAt) }).toEqual({
    remaining: [0],
    expiresAt: [START + 100_000 + 3 * MINUTE],
  });
});

test(`an idle day of ${RENEWALS_A_DAY} renewals and ${TURNS_A_DAY} budget reads reads under 1 MB of the platform`, async () => {
  const f = laptop();
  await f.registered();
  setSystemTime(new Date(START + 2 * MINUTE));
  const renewal = await f.measured(() => f.renew({ remainingPercent: 63, maybePackageVersions: Option.none() }));
  const budgetRead = await f.measured(() => f.budgets());
  // A renewal also reads this machine's report, in the organization's own tables, to renew it.
  const reportBytes = JSON.stringify(await f.reports()).length;
  const day = RENEWALS_A_DAY * (renewal.bytes + reportBytes) + TURNS_A_DAY * budgetRead.bytes;
  expect(day).toBeLessThan(1_000_000);
  // Before, each renewal read the row twice and each budget read every row: the graph alone is most of that.
  const rowBytes = JSON.stringify(await found(f.app.query(f.component.workflows.get, { workflow: f.workflow }))).length;
  expect(RENEWALS_A_DAY * (2 * rowBytes + reportBytes) + TURNS_A_DAY * rowBytes).toBeGreaterThan(day);
});
