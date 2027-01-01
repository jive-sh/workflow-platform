import { expect, test } from "bun:test";
import { Schema } from "effect";
import { MOST_TASK_RUNS } from "../../component/tasks";
import { sessionFor } from "../sessions";
import { intake, ITEM, organization, otherMachine, RETRACTING, work } from "./feedback-server";

const REFUSED = { status: 403, body: { refused: true, reason: "This worker's token doesn't allow this." } };
const NOT_FOUND = { status: 404, body: { outcome: "notFound" } };

/** When a call ran: no earlier than `from`, no later than `to`. */
interface Span {
  readonly from: number;
  readonly to: number;
}
const during = async <Answer>(call: () => Promise<Answer>): Promise<{ readonly answer: Answer; readonly span: Span }> => {
  const from = Date.now();
  const answer = await call();
  return { answer, span: { from, to: Date.now() } };
};
const Since = Schema.Struct({ since: Schema.Finite });
const At = Schema.Struct({ at: Schema.Finite });
/** The time an answer names under `key`, which has to fall in the span of the call that set it. */
const expectWithin = (body: unknown, key: "since" | "at", { from, to }: Span) => {
  const time = key === "since" ? Schema.decodeUnknownSync(Since)(body).since : Schema.decodeUnknownSync(At)(body).at;
  expect(time).toBeGreaterThanOrEqual(from);
  expect(time).toBeLessThanOrEqual(to);
};

test("an item queued before its first step says which step, and reading it changes nothing", async () => {
  const org = await organization();
  const task = await org.add();
  expect(await org.status()).toEqual({ status: 200, body: { outcome: "queued", task, step: "retire" } });
  expect(await org.status()).toEqual({ status: 200, body: { outcome: "queued", task, step: "retire" } });
  expect(await org.read(task)).toEqual({});
  // Still waiting where it was: the next worker takes it.
  await org.taken("retire");
});

test("an item in a step names the step and since when, and between steps the step it waits for", async () => {
  const org = await organization();
  const task = await org.add();
  const { answer: retire, span } = await during(() => org.taken("retire"));
  const inStep = await org.status();
  expect(inStep).toMatchObject({ status: 200, body: { outcome: "inStep", task, step: "retire" } });
  expectWithin(inStep.body, "since", span);
  await org.complete(retire, "retired");
  expect(await org.status()).toEqual({ status: 200, body: { outcome: "queued", task, step: "draft" } });
});

test("an ended item names its end and when it got there, with the fields its task ended with", async () => {
  const org = await organization();
  const task = await org.add();
  await org.complete(await org.taken("retire"), "retired");
  await org.complete(await org.taken("draft"), "drafted");
  const install = await org.taken("install");
  const { span } = await during(() => org.complete(install, "installed"));
  const ended = await org.status();
  expect(ended).toEqual({
    status: 200,
    body: { outcome: "ended", task, endedAs: "installed", at: expect.any(Number), fields: { item: ITEM, machine: "laptop", earlierTries: false } },
  });
  expectWithin(ended.body, "at", span);
});

test("a retracted item says when it was retracted, whether it waited or was in a step then", async () => {
  const waiting = await organization();
  const task = await waiting.add();
  const { span } = await during(() => waiting.retract());
  const retracted = await waiting.status();
  expect(retracted).toEqual({ status: 200, body: { outcome: "retracted", task, at: expect.any(Number) } });
  expectWithin(retracted.body, "at", span);

  const running = await organization();
  const inDraft = await running.add();
  await running.complete(await running.taken("retire"), "retired");
  const draft = await running.taken("draft");
  const { answer: retraction, span: retractedAt } = await during(() => running.retract());
  expect(retraction.body).toMatchObject({ outcome: "retractedWhenStepEnds", step: "draft" });
  const whileInStep = await running.status();
  expect(whileInStep).toEqual({ status: 200, body: { outcome: "retracted", task: inDraft, at: expect.any(Number) } });
  expectWithin(whileInStep.body, "at", retractedAt);
  await running.complete(draft, "drafted");
  expect(await running.status()).toEqual(whileInStep);
});

test("another machine's item answers exactly as an item never added: 404, not found, and nothing of its task read", async () => {
  const org = await organization();
  await org.add();
  const never = await org.measured(() => org.status("never-added"));
  expect(never).toEqual({ answer: NOT_FOUND, statusCalls: [], documents: {} });
  expect(await org.measured(() => org.status(ITEM, otherMachine))).toEqual(never);
  // The machine that added it is told where it is.
  expect((await org.status(ITEM, intake)).status).toBe(200);
});

test(`an item whose task has ${MOST_TASK_RUNS + 1} runs is read from the same few rows as one in its first step, and none of its runs`, async () => {
  const org = await organization();
  const task = await org.add();
  await org.taken("retire");
  const first = await org.measured(() => org.status());
  // The task, its workflow's registered graph, and the one flow its task event started.
  expect(first).toEqual({
    answer: { status: 200, body: { outcome: "inStep", task, step: "retire", since: expect.any(Number) } },
    statusCalls: [task],
    documents: { tasks: 1, workflows: 1, flows: 1 },
  });
  await org.runsOf(task, MOST_TASK_RUNS + 1);
  expect(await org.measured(() => org.status())).toEqual(first);
});

test("a work token, and a name no machine gives an item, are refused as a retraction is, and a request naming no item is 400", async () => {
  const org = await organization();
  await org.add();
  expect(await org.status(ITEM, work)).toEqual(REFUSED);
  for (const item of ["", "../../x", "a b", "x".repeat(161)]) expect(await org.status(item)).toEqual(REFUSED);
  const unnamed = await org.app.fetch("/worker/feedback", { headers: { "x-jive-session-token": sessionFor(intake) } });
  expect({ status: unnamed.status, body: await unnamed.json() }).toEqual({ status: 400, body: { refused: true, reason: "not a feedback item's id" } });
});

test("an organization that gives no task status refuses every item and says so", async () => {
  const org = await organization(RETRACTING, { tellsStatus: false });
  await org.add();
  expect(await org.status()).toEqual({ status: 404, body: { refused: true, reason: "this organization doesn't tell what became of feedback" } });
});
