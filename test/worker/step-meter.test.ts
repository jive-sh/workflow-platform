import { describe, expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { RUN_DEFAULTS } from "../../src/definition/agent-runner";
import { NOTHING_USED } from "../../src/definition/outcome";
import { type IProgramBuild, ProgramBuildFailed } from "../../src/definition/program-build";
import { StepMeter } from "../../worker/step-meter";
import { noSpend } from "../../src/graph";

test("a priced call does not erase the earlier missing provider charge", async () => {
  const meter = new StepMeter();
  const usage = [{ provider: "example", model: "draft", unit: "usd", value: 1 }] as const;
  const runner = meter.meteredAgentRunner({
    maybeForResource: Option.none(),
    *run({ prompt }) {
      return {
        output: "",
        agent: "example",
        transcript: { name: "log", ref: "ref" },
        stoppedAtTurnLimit: false,
        spend: noSpend,
        maybeUsage: prompt === "priced" ? Option.some(usage) : Option.none(),
      };
    },
  });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* runner.run({ ...RUN_DEFAULTS, prompt: "unpriced", files: [] });
      yield* runner.run({ ...RUN_DEFAULTS, prompt: "priced", files: [] });
      return yield* meter.measurements({ files: [], reported: NOTHING_USED, maybeFingerprint: Option.none() });
    }),
  );
  expect(Option.fromUndefinedOr(result.usage)).toEqual(Option.some([...usage]));
  expect(Option.fromUndefinedOr(result.usageIncomplete)).toEqual(Option.some(true));
});

/** A build whose whole-program builds compile three functions, and whose unit compiles always compile. */
const build: IProgramBuild = {
  *build() {
    return { linked: true, functions: { total: 3, compiled: 3, failing: 0, excluded: 0 }, failure: Option.none() };
  },
  *compileUnit() {
    return yield* Effect.succeed({ compiles: true, error: Option.none() });
  },
};

describe("a step's compiles", () => {
  test("count a build's compiled functions and one for each unit compile", async () => {
    const meter = new StepMeter();
    const metered = meter.meteredProgramBuild(build);
    const compiles = await Effect.runPromise(
      Effect.gen(function* () {
        yield* metered.build({ changedFunctions: [] });
        yield* metered.compileUnit({ address: 0x401000 });
        yield* metered.compileUnit({ address: 0x401200 });
        return (yield* meter.measurements({ files: [], reported: NOTHING_USED, maybeFingerprint: Option.none() })).spend.compiles;
      }),
    );
    expect(compiles).toBe(5);
    expect(new ProgramBuildFailed({ cause: "x" }).message).toBe("the program build failed: x");
  });
});
