import { expect, test } from "bun:test";
import { Option } from "effect";
import { MOST_TASK_RUNS } from "../../component/tasks";
import { sessionFor } from "../sessions";
import { intake, ITEM, organization, work } from "./feedback-server";

test("an item queued before its first step is found by its id and the delivering machine alone, and ends retracted", async () => {
  const org = await organization();
  const task = await org.add();
  // Nothing of the machine's own outbox is sent: only the item's id, under its intake token.
  expect(await org.retract()).toEqual({ status: 200, body: { outcome: "retracted", task, changesThatStay: [] } });
  expect(await org.read(task)).toEqual({ endedAs: "retracted" });
  expect(Option.fromNullOr(await org.take("retire"))).toEqual(Option.none());
});

test("the same request sent twice says it was already retracted and changes nothing", async () => {
  const org = await organization();
  const task = await org.add();
  await org.retract();
  expect(await org.retract()).toEqual({ status: 200, body: { outcome: "alreadyRetracted", task, at: expect.any(Number) } });
  expect(await org.read(task)).toEqual({ endedAs: "retracted" });
});

test("a task in a step that changes nothing outside ends retracted when that step ends, and names the step that already did", async () => {
  const org = await organization();
  const task = await org.add();
  await org.complete(await org.taken("retire"), "retired", Option.some("2 of 5 cases retired"));
  const draft = await org.taken("draft");
  expect(await org.retract()).toEqual({
    status: 200,
    body: {
      outcome: "retractedWhenStepEnds",
      task,
      step: "draft",
      changesThatStay: [{ step: "retire", title: "Retire cases", stays: "the A/B cases it retired stay retired", note: "2 of 5 cases retired" }],
    },
  });
  await org.complete(draft, "drafted");
  expect(await org.read(task)).toEqual({ endedAs: "retracted" });
  expect(Option.fromNullOr(await org.take("install"))).toEqual(Option.none());
});

test("a task in a step that changes something outside is refused until it ends, and an installed task is refused with what it installed", async () => {
  const org = await organization();
  const task = await org.add();
  await org.complete(await org.taken("retire"), "retired");
  await org.complete(await org.taken("draft"), "drafted");
  const install = await org.taken("install");
  expect(await org.retract()).toEqual({ status: 409, body: { outcome: "inStep", task, step: "install" } });
  await org.complete(install, "installed");
  expect(await org.retract()).toEqual({
    status: 409,
    body: { outcome: "ended", task, endedAs: "installed", at: expect.any(Number), fields: { item: ITEM, machine: "laptop", earlierTries: false } },
  });
  expect(await org.read(task)).toEqual({ endedAs: "installed" });
});

test("an unknown item, and another machine's item, are not found, and the item stays as it was", async () => {
  const org = await organization();
  const task = await org.add();
  expect(await org.retract("never-added")).toEqual({ status: 404, body: { outcome: "notFound" } });
  expect(await org.retract(ITEM, { ...intake, device: "d2", deviceName: "desktop" })).toEqual({ status: 404, body: { outcome: "notFound" } });
  expect(await org.read(task)).toEqual({});
  expect(await org.retract(ITEM, work)).toEqual({ status: 403, body: { refused: true, reason: "This worker's token doesn't allow this." } });
});

test.each([{ item: "" }, { item: "../../x" }, { item: "a b" }, { item: "x".repeat(161) }])(
  "a retraction under a name no machine gives one is refused, as adding one is: $item",
  async ({ item }) => {
    const org = await organization();
    const task = await org.add();
    expect(await org.retract(item)).toEqual({ status: 403, body: { refused: true, reason: "This worker's token doesn't allow this." } });
    expect(await org.read(task)).toEqual({});
  },
);

test("a body that names no item is refused as 400, and one larger than an item's id could need as 413", async () => {
  const org = await organization();
  const send = async (body: string) => {
    const response = await org.app.fetch("/worker/feedback/retract", { headers: { "x-jive-session-token": sessionFor(intake) }, method: "POST", body });
    return { status: response.status, body: await response.json() };
  };
  expect(await send("not json")).toEqual({ status: 400, body: { refused: true, reason: "not a feedback item's id" } });
  expect(await send(JSON.stringify({ task: "t1" }))).toEqual({ status: 400, body: { refused: true, reason: "not a feedback item's id" } });
  expect(await send(JSON.stringify({ item: "x".repeat(700) }))).toEqual({ status: 413, body: { refused: true, reason: "the request is too large" } });
});

test("a retraction racing a worker taking the task never lets it reach Install, whichever comes first", async () => {
  const first = await organization();
  const beforeTake = await first.add();
  await first.retract();
  expect(Option.fromNullOr(await first.take("retire"))).toEqual(Option.none());
  expect(await first.read(beforeTake)).toEqual({ endedAs: "retracted" });

  const second = await organization();
  const afterTake = await second.add();
  const retire = await second.taken("retire");
  // Retire writes outside, so the retraction waits for it; once it ends, the task waits before Draft and is withdrawn there.
  expect((await second.retract()).body).toEqual({ outcome: "inStep", task: afterTake, step: "retire" });
  await second.complete(retire, "retired");
  expect((await second.retract()).body).toMatchObject({ outcome: "retracted", task: afterTake });
  expect(Option.fromNullOr(await second.take("draft"))).toEqual(Option.none());
  expect(Option.fromNullOr(await second.take("install"))).toEqual(Option.none());
});

test("a registered version with no retracted end, or an organization that can't withdraw, retracts nothing and says so", async () => {
  const older = await organization({ endStates: [], withdraws: true });
  const task = await older.add();
  expect(await older.retract()).toEqual({
    status: 409,
    body: { outcome: "notRetractableYet", task, reason: "the registered version of refine has no final retracted end yet" },
  });
  expect(await older.read(task)).toEqual({});
  const without = await organization({ endStates: ["retracted"], withdraws: false });
  await without.add();
  expect(await without.retract()).toEqual({ status: 404, body: { refused: true, reason: "this organization doesn't retract feedback" } });
});

test("a task with more runs than one read gives is left as it is and the refusal says why, since what of them stays can't be told", async () => {
  const org = await organization();
  const task = await org.add();
  await org.runsOf(task, MOST_TASK_RUNS + 1);
  expect(await org.retract()).toEqual({
    status: 409,
    body: { refused: true, reason: "this item's task has more step runs than one read gives, so what of them stays can't be told" },
  });
  expect(await org.read(task)).toEqual({});
});

test("a task with as many runs as one read gives is retracted, naming what stays", async () => {
  const org = await organization();
  const task = await org.add();
  await org.runsOf(task, MOST_TASK_RUNS);
  expect((await org.retract()).body).toMatchObject({ outcome: "retracted", task });
});
