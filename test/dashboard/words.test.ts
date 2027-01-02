import { describe, expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import type { GraphStep } from "../../src/graph";
import { accessWords, dollars, duration, modelChoiceWords, tokenWords, workflowWords } from "../../dashboard/words";
import { nth } from "../present";

describe("figures in words", () => {
  test("tokens read in millions, thousands or as they are", () => {
    expect(tokenWords(1_234_567)).toBe("1.2 M tokens");
    expect(tokenWords(35_400)).toBe("35 k tokens");
    expect(tokenWords(812)).toBe("812 tokens");
  });

  test("a cost under a cent says so rather than reading $0.00", () => {
    expect(dollars(12.4)).toBe("$12.40");
    expect(dollars(0.004)).toBe("under $0.01");
    expect(dollars(0)).toBe("$0.00");
  });

  test("a duration names its two largest units", () => {
    expect(duration(4 * 60_000 + 12_000)).toBe("4 min 12 s");
    expect(duration(23 * 60_000)).toBe("23 min");
    expect(duration(2 * 86_400_000 + 3_600_000)).toBe("2 days 1 h");
    expect(duration(9_000)).toBe("9 s");
  });

  test("a workflow's id reads as words, a one-letter word included", () => {
    expect(workflowWords("matchAFunction")).toBe("Match a function");
    expect(workflowWords("fitTheSource")).toBe("Fit the source");
    expect(workflowWords("build")).toBe("Build");
  });
});

describe("a step's access in words", () => {
  const agent: GraphStep = {
    id: "learnFromBlocked",
    kind: "agent",
    endStates: ["found something new", "nothing new"],
    access: { services: ["AgentRunner", "DecompRecords"], tasks: { read: ["matchAFunction"], write: ["matchAFunction"] } },
  };

  test("says what the step can use and whose tasks it can read and change, an organization's own service by its words", () => {
    expect(accessWords(agent, { DecompRecords: "decomp-service records" })).toEqual([
      "Can use: agents, decomp-service records.",
      "Can read tasks of: Match a function.",
      "Can change tasks of: Match a function.",
    ]);
  });

  test("a service nobody named is shown by its key, and a step with no access says it can use nothing", () => {
    expect(Arr.get(accessWords(agent), 0)).toEqual(Option.some("Can use: agents, DecompRecords."));
    expect(accessWords({ id: "alreadyLearned", kind: "code", endStates: ["not learned yet"], access: { services: [] } })).toEqual([
      "Can use: nothing.",
      "Can read tasks of: nothing.",
      "Can change tasks of: nothing.",
    ]);
  });

  test("a sub-workflow step points at its workflow's steps, and an undeclared step says so", () => {
    expect(nth(accessWords({ id: "decompile", kind: "workflow", endStates: ["matched"], workflow: { name: "decompile" } }), 0)).toContain(
      "inside the Decompile workflow",
    );
    expect(accessWords({ id: "old", kind: "code", endStates: ["done"] })).toEqual(["Access: not declared."]);
  });
});

const opus = { model: "claude-opus-5-5" };
const gpt = { model: "gpt-6.2-sol" };
const first = { name: "claude-opus-5-5", connector: "First account" };
const second = { name: "claude-opus-5-5", connector: "Second account" };
const unbound = { name: "gpt-6.2-sol" };
test.each([
  {
    name: "each choice with the account the readings show, and alone where they show none",
    maybeReadings: Option.some([first, second, unbound]),
    words: ["claude-opus-5-5 via First account", "claude-opus-5-5 via Second account", "gpt-6.2-sol"],
  },
  {
    name: "the models alone without readings",
    maybeReadings: Option.none(),
    words: ["claude-opus-5-5", "claude-opus-5-5", "gpt-6.2-sol"],
  },
  {
    name: "no account from readings of other choices",
    maybeReadings: Option.some([{ ...first, name: "gpt-6.2-sol" }, second, unbound]),
    words: ["claude-opus-5-5", "claude-opus-5-5", "gpt-6.2-sol"],
  },
  {
    name: "no account from an empty account name",
    maybeReadings: Option.some([{ ...first, connector: "" }, { name: "claude-opus-5-5" }, unbound]),
    words: ["claude-opus-5-5", "claude-opus-5-5", "gpt-6.2-sol"],
  },
])("model priority names $name", ({ maybeReadings, words }) => {
  expect(modelChoiceWords({ choices: [opus, opus, gpt], maybeReadings })).toEqual(words);
});
