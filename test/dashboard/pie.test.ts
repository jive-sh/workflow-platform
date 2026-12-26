import { describe, expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import { pieHtml, type PieSlice, topSlices } from "../../dashboard/pie";

const slice = (step: string, value: number): PieSlice => ({ maybeStep: Option.some(step), label: step, value, words: `${value} tasks` });

describe("the pie of a metric across steps", () => {
  test("keeps the six largest steps and adds up the rest as other steps", () => {
    const slices = topSlices({ slices: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => slice(`s${n}`, n)), wordsOf: (n) => `${n} tasks` });
    expect(slices.map((each) => each.label)).toEqual(["s8", "s7", "s6", "s5", "s4", "s3", "other steps"]);
    expect(Arr.last(slices)).toEqual(Option.some({ maybeStep: Option.none(), label: "other steps", value: 3, words: "3 tasks" }));
  });

  test("drops steps at zero and keeps seven steps whole rather than folding one", () => {
    const slices = topSlices({ slices: [0, 1, 2, 3, 4, 5, 6, 7].map((n) => slice(`s${n}`, n)), wordsOf: String });
    expect(slices).toHaveLength(7);
    expect(slices.some((each) => each.label === "other steps")).toBe(false);
  });

  test("names every slice with its value and share in the list, and a tiny share reads as under 1%", () => {
    const html = pieHtml({ title: "Tasks", slices: [slice("big", 990), slice("tiny", 1)], dark: true, empty: "none" });
    expect(html).toContain("990 tasks, 100%");
    expect(html).toContain("1 tasks, under 1%");
    // A slice too thin to label on the pie still has its name in the list, and a click target.
    expect(html).toContain('data-step="tiny"');
  });

  test("labels only slices of 8% or more on the pie itself", () => {
    const html = pieHtml({ title: "Tasks", slices: [slice("big", 95), slice("small", 5)], dark: false, empty: "none" });
    const onPie = html.slice(0, html.indexOf("<ul"));
    expect(onPie).toContain(">big</text>");
    expect(onPie).not.toContain(">small</text>");
  });

  test("says why it is empty, and escapes names", () => {
    expect(pieHtml({ title: "Cost", slices: [], dark: true, empty: "Nothing spent yet." })).toContain("Nothing spent yet.");
    expect(pieHtml({ title: "T", slices: [{ maybeStep: Option.some("a"), label: "<b>", value: 1, words: "1" }], dark: true, empty: "" })).toContain(
      "&lt;b&gt;",
    );
  });
});
