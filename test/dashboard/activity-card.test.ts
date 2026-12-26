import { expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import type { ActivitySelection } from "../../dashboard/activity";
import { findCommentControl, taskIntake, taskOutline } from "../../dashboard/activity-card";
import { layoutActivity } from "../../dashboard/activity-graph";
import { nth } from "../present";

test.each([
  { name: "narrow branch", width: 132, height: 256 },
  { name: "odd width", width: 277, height: 98 },
  { name: "wrapped description and effects", width: 308, height: 213.5 },
])("the incoming wire ends on the $name border peak", async ({ width, height }) => {
  const layout = await layoutActivity({
    boxes: [
      { id: "line:input", width: 90, height: 30, exits: [] },
      { id: "node:task", width, height: height + taskIntake, exits: [] },
    ],
    connections: [{ from: "line:input", to: "node:task" }],
  });
  const task = Option.getOrThrow(Arr.findFirst(Option.getOrThrow(Option.fromUndefinedOr(layout.children)), (box) => box.id === "node:task"));
  const end = nth(Option.getOrThrow(Option.fromUndefinedOr(nth(Option.getOrThrow(Option.fromUndefinedOr(layout.edges)), 0).sections)), 0).endPoint;
  const x = end.x - Option.getOrThrow(Option.fromUndefinedOr(task.x));
  const y = end.y - Option.getOrThrow(Option.fromUndefinedOr(task.y)) - taskIntake;
  expect({ x, y }).toEqual({ x: width / 2, y: -8 });
  const outline = taskOutline({ width, height });
  expect(outline).toContain(`H${x - 8} L${x} ${y} L${x + 8} 0 H`);
  expect(outline).toContain(`V${height - 13}`);
});

const selection = { workflow: "review", key: "step:original", label: "Review" } as const;

test.each([
  { count: 0, text: "", label: "Review · 0 comments" },
  { count: 1, text: "1", label: "Review · 1 comment" },
  { count: 126, text: "126", label: "Review · 126 comments" },
])("the task bubble opens the original selection with $count comments", ({ count, text, label }) => {
  const opened: ActivitySelection[] = [];
  const control = Option.getOrThrow(
    findCommentControl({
      selection,
      commentCounts: new Map([[selection.key, count]]),
      maybeOnComment: Option.some((item) => opened.push(item)),
    }),
  );
  expect(control).toMatchObject({ text, label });
  expect(opened).toHaveLength(0);
  control.open();
  expect(opened).toEqual([selection]);
});

test("only tasks offer a new discussion and read-only views have no comment button", () => {
  expect(findCommentControl({ selection, commentCounts: new Map([[selection.key, 2]]), maybeOnComment: Option.none() })).toEqual(Option.none());
  const line = { ...selection, key: "line:input" } as const;
  const maybeOnComment = Option.some(() => {});
  expect(findCommentControl({ selection: line, maybeOnComment, commentCounts: new Map() })).toEqual(Option.none());
  const maybeControl = findCommentControl({ selection: line, maybeOnComment, commentCounts: new Map([[line.key, 4]]) });
  expect(Option.map(maybeControl, (control) => control.text)).toEqual(Option.some("4"));
});
