import { sessionOf, testCredential } from "../sessions";
import { describe, expect, test } from "bun:test";
import { componentsGeneric, defineSchema, makeFunctionReference, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import {
  TRANSCRIPT_PART_BYTES,
  TaskSchema,
  WORKFLOW_VIEW_DEFAULTS,
  Workflow,
  spendingLimitTables,
  textPartOf,
  workerTables,
  workflowAdmissionTables,
  workflowViewFunctions,
  type AuthorizeWorkflowPerson,
} from "../../src";
import type { TranscriptFileModel } from "../../src/workflows/transcripts";
import { jsonNull } from "../nulls";

/*
 * A member reads a run's transcript through the organization's `transcript` view, a part at a time, over a component that
 * answers what the run's record lists. The record holds what the run's worker reported, so only a file the organization
 * recorded as stored by that run is read, or, recorded by 8.6.0 or earlier with no run, for that run's workflow and task.
 */

const ORGANIZATION = "acme";
const NULL = jsonNull;
const NAME = "transcript.jsonl";

const person = (subject: string, organization = ORGANIZATION) => ({ subject, issuer: "https://jive.sh", organization, role: "member", kind: "person" });
const member = person("member-1");
const CALLERS_REFUSED = [
  { name: "an anonymous caller", maybeIdentity: Option.none<object>() },
  { name: "a member of another organization", maybeIdentity: Option.some<object>(person("stranger-1", "other-org")) },
  { name: "a worker", maybeIdentity: Option.some<object>({ subject: "laptop", issuer: "https://jive.sh", organization: ORGANIZATION, kind: "worker" }) },
  { name: "a CI job", maybeIdentity: Option.some<object>({ subject: "repo:acme/app", issuer: "https://token.actions.githubusercontent.com", kind: "job" }) },
];

const Person = Schema.Struct({ organization: Schema.String, kind: Schema.Literal("person") });
const authorizePerson: AuthorizeWorkflowPerson = async (_ctx, { sessionToken }) => {
  const isMember = Option.exists(Option.flatMap(sessionOf(sessionToken), Schema.decodeUnknownOption(Person)), (caller) => caller.organization === ORGANIZATION);
  return isMember ? { status: "allowed" } : { status: "refused", reason: "Only a member of this organization may read its workflows." };
};

const define = (name: string) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name,
    task: TaskSchema.make({ fields: Schema.Struct({ name: Schema.String }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      write: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "write" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "done" }, to: { end: "done" } },
    ],
  });
const WORKFLOWS = [define("review"), define("other")];

/** The run every read names: task t1's second try of step `write` in `review`, and its first transcript. */
const RUN = { workflow: "review", task: "t1", step: "write", call: 2, transcript: 0 };
const NOT_FOUND = { tag: "TranscriptNotFound", message: "That run has no such transcript." };

const start = () => {
  const asked: Array<{ readonly workflow: string; readonly args: unknown }> = [];
  /** What each workflow's run record lists, as the component's `tasks.runTranscript` answers. */
  const listed = new Map<string, object>();
  const app = convexTest(defineSchema({ ...workflowAdmissionTables, ...spendingLimitTables, ...workerTables }), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/workflowView.ts": () =>
      Promise.resolve(workflowViewFunctions({ ...WORKFLOW_VIEW_DEFAULTS, workflows: WORKFLOWS, components: componentsGeneric(), authorizePerson })),
  });
  for (const { name: workflow } of WORKFLOWS) {
    app.registerComponent(workflow, defineSchema({}), {
      [`./${workflow}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${workflow}/tasks.ts`]: () =>
        Promise.resolve({
          runTranscript: queryGeneric((_ctx, args) => {
            asked.push({ workflow, args });
            return Option.getOrElse(Option.fromUndefinedOr(listed.get(workflow)), () => NULL);
          }),
        }),
    });
  }
  /** Stores `content` on the organization's server, as a worker's file of `file`'s workflow and task when it gives one. */
  const store = (
    content: string | Uint8Array<ArrayBuffer>,
    maybeFile: Option.Option<Pick<TranscriptFileModel["workerFiles"]["document"], "workflow" | "task" | "run">>,
  ) =>
    app.run(async ({ db, storage }) => {
      const ref = await storage.store(new Blob([content]));
      for (const file of Option.toArray(maybeFile)) await db.insert("workerFiles", { ref, name: NAME, size: 0, device: "d1", writtenAt: 0, ...file });
      return ref;
    });
  /** Stores `content` as the worker that ran the run stored it: for the run itself, of its workflow and task. */
  const keep = (content: string | Uint8Array<ArrayBuffer>) => store(content, Option.some({ workflow: "review", task: "t1", run: "r1" }));
  /** The run's record lists `ref` as its transcript, with its task and its own id. */
  const lists = (ref: string) => listed.set("review", { task: "t1", file: { name: NAME, ref }, run: "r1" });
  /** Reads the run's transcript as the caller of that identity, with what `more` says besides. */
  const readAs = (maybeIdentity: Option.Option<object>, more: object = {}) =>
    app.action(makeFunctionReference<"action">("workflowView:transcript"), { ...RUN, ...more, ...testCredential(maybeIdentity) });
  const read = (more: object = {}) => readAs(Option.some(member), more);
  return { app, asked, store, keep, lists, readAs, read };
};

const TextPart = Schema.Struct({
  outcome: Schema.Literal("text"),
  name: Schema.String,
  size: Schema.Number,
  from: Schema.Number,
  text: Schema.String,
  next: Schema.OptionFromOptionalKey(Schema.Number),
});
const decodeTextPart = Schema.decodeUnknownSync(TextPart);
const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

describe("a member", () => {
  test("reads a short transcript in one part, naming the run and not the file, and the component is asked only for the run", async () => {
    const { keep, lists, read, asked } = start();
    lists(await keep("one line\n"));
    expect(await read()).toEqual({ outcome: "text", name: NAME, size: 9, from: 0, text: "one line\n" });
    expect(asked).toEqual([{ workflow: "review", args: RUN }]);
  });

  test("reads a long transcript in parts of at most TRANSCRIPT_PART_BYTES, each cut between characters, following next", async () => {
    const { keep, lists, read } = start();
    // One byte, then two-byte characters: the limit of every part falls inside a character.
    const text = `a${"é".repeat(TRANSCRIPT_PART_BYTES)}`;
    lists(await keep(text));
    const parts: Array<typeof TextPart.Type> = [];
    let maybeFrom = Option.some(0);
    while (Option.isSome(maybeFrom)) {
      const part = decodeTextPart(await read({ from: maybeFrom.value }));
      parts.push(part);
      maybeFrom = part.next;
    }
    expect(parts.map(({ from }) => from)).toEqual([0, TRANSCRIPT_PART_BYTES - 1, 2 * TRANSCRIPT_PART_BYTES - 1]);
    expect(parts.every(({ text: part, size }) => utf8Length(part) <= TRANSCRIPT_PART_BYTES && size === 1 + 2 * TRANSCRIPT_PART_BYTES)).toBe(true);
    expect(parts.map(({ text: part }) => part).join("")).toBe(text);
  });

  test("is told a file its worker kept on its own machine is there, without an error", async () => {
    const { lists, read } = start();
    lists(`${"ab".repeat(32)}/${NAME}`);
    expect(await read()).toEqual({ outcome: "onWorker", name: NAME });
  });

  test("is told a stored transcript that was deleted is gone", async () => {
    const { app, keep, lists, read } = start();
    const ref = await keep("one line\n");
    lists(ref);
    await app.run(({ storage }) => storage.delete(ref));
    expect(await read()).toEqual({ outcome: "gone", name: NAME });
  });

  test("is told a file that isn't UTF-8 text isn't text, and never given its bytes as text", async () => {
    const { keep, lists, read } = start();
    lists(await keep(Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d])));
    expect(await read()).toEqual({ outcome: "notText", name: NAME, size: 4 });
  });

  test.each([
    { name: "inside a character", from: 2 },
    { name: "past the end", from: 4 },
    { name: "before the start", from: -1 },
    { name: "at no whole byte", from: 0.5 },
  ])("reads no part from $name", async ({ from }) => {
    const { keep, lists, read } = start();
    lists(await keep("aé"));
    await expect(read({ from })).rejects.toMatchObject({ data: { tag: "InvalidTranscriptPart" } });
  });

  test("reads a transcript stored by 8.6.0 or earlier, whose record names no run, for a run of its task", async () => {
    const { store, lists, read } = start();
    lists(await store("one line\n", Option.some({ workflow: "review", task: "t1" })));
    expect(await read()).toEqual({ outcome: "text", name: NAME, size: 9, from: 0, text: "one line\n" });
  });

  test.each([
    { name: "no file the organization recorded", file: Option.none() },
    { name: "a file another run of its task stored", file: Option.some({ workflow: "review", task: "t1", run: "r0" }) },
    { name: "a file stored for another task", file: Option.some({ workflow: "review", task: "t2" }) },
    { name: "a file stored for another workflow's task", file: Option.some({ workflow: "other", task: "t1" }) },
  ])("is refused a transcript the run's record names that is $name, as one that isn't there", async ({ file }) => {
    const { store, lists, read } = start();
    lists(await store("someone else's text", file));
    await expect(read()).rejects.toMatchObject({ data: NOT_FOUND });
  });

  test("is refused a transcript the run doesn't list, the same way", async () => {
    await expect(start().read()).rejects.toMatchObject({ data: NOT_FOUND });
  });
});

test.each(CALLERS_REFUSED)("$name reads no transcript, and nothing of the run is asked", async ({ maybeIdentity }) => {
  const { keep, lists, readAs, asked } = start();
  lists(await keep("one line\n"));
  await expect(readAs(maybeIdentity)).rejects.toMatchObject({ data: { tag: "WorkflowAccessRefused" } });
  expect(asked).toEqual([]);
});

describe("a part of UTF-8 text", () => {
  const text = "a😀é中b€😀";
  const bytes = new TextEncoder().encode(text);

  test.each([{ most: 4 }, { most: 5 }, { most: 6 }, { most: 7 }, { most: 9 }, { most: 64 }])(
    "of at most $most bytes ends before the character the limit would split, and the parts make the text",
    ({ most }) => {
      const parts: Array<string> = [];
      let maybeFrom = Option.some(0);
      while (Option.isSome(maybeFrom)) {
        const part = Option.getOrThrow(textPartOf(bytes, maybeFrom.value, most));
        expect(utf8Length(part.text)).toBeLessThanOrEqual(most);
        expect(part.text.length).toBeGreaterThan(0);
        parts.push(part.text);
        maybeFrom = part.maybeNext;
      }
      expect(parts.join("")).toBe(text);
    },
  );

  test.each([
    { name: "inside a four-byte character", from: 2 },
    { name: "past the end", from: bytes.length + 1 },
    { name: "at no whole byte", from: 1.5 },
  ])("starts nowhere $name", ({ from }) => {
    expect(Option.isNone(textPartOf(bytes, from, 8))).toBe(true);
  });

  test("keeps a byte order mark, so no character of a part that starts with one is lost", () => {
    const marked = new TextEncoder().encode("ab﻿c");
    expect(Option.map(textPartOf(marked, 2, 8), ({ text: part }) => part)).toEqual(Option.some("﻿c"));
  });
});
