import { describe, expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { RUN_DEFAULTS } from "../../src/definition/agent-runner";
import { NOTHING_USED, type StepUse } from "../../src/definition/outcome";
import { type IProgramBuild, ProgramBuildFailed } from "../../src/definition/program-build";
import { ResourceCallFailed, ResourceCallRefused } from "../../src/definition/resources";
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

describe("a step's report", () => {
  const measuredWith = (meter: StepMeter, reported: StepUse) => Effect.runSync(meter.measurements({ files: [], reported, maybeFingerprint: Option.none() }));
  const charge = { provider: "example", model: "draft", unit: "usd", value: 1 } as const;

  test("is kept apart from the measured compiles and usage, and absent when the step reported nothing", () => {
    const meter = new StepMeter();
    const measurements = measuredWith(meter, { ...NOTHING_USED, compiles: 7, usage: [charge, charge] });
    expect({ spend: measurements.spend, maybeUsage: Option.fromUndefinedOr(measurements.usage) }).toEqual({ spend: noSpend, maybeUsage: Option.none() });
    expect(Option.fromUndefinedOr(measurements.reported)).toEqual(Option.some({ compiles: 7, usage: [charge, charge] }));
    expect(Object.keys(measuredWith(meter, NOTHING_USED))).not.toContain("reported");
  });
});

describe("a step's own resource calls", () => {
  const judged = (answer: Effect.Effect<unknown, ResourceCallFailed | ResourceCallRefused>, resource = "judge") => {
    const meter = new StepMeter();
    const resources = meter.meteredResources(
      {
        *call() {
          return yield* answer;
        },
      },
      (name) => name === "judge",
    );
    Effect.runSync(Effect.result(Effect.gen(() => resources.call({ resource, module: "classifiers", function: "classify", args: {} }))));
    return Option.fromUndefinedOr(Effect.runSync(meter.measurements({ files: [], reported: NOTHING_USED, maybeFingerprint: Option.none() })).usageIncomplete);
  };
  const call = "classifiers.classify";

  test("leave the usage incomplete where a model answered, or may have, since the meter can't measure what it spent", () => {
    expect(judged(Effect.succeed({ status: "classified" }))).toEqual(Option.some(true));
    expect(judged(Effect.fail(new ResourceCallFailed({ resource: "judge", call, cause: "no answer" })))).toEqual(Option.some(true));
  });

  test("leave it measured where the call was refused before a connector, or reached no model", () => {
    const refusal = { tag: "WorkerRefused", message: "not this run's" };
    expect(judged(Effect.fail(new ResourceCallRefused({ resource: "judge", call, refusal })))).toEqual(Option.none());
    expect(judged(Effect.succeed({ status: "found" }), "repository")).toEqual(Option.none());
  });
});
