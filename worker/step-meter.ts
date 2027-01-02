import { Effect, Option, Result } from "effect";
import type { AgentRunInput, AgentRunResult, IAgentRunner } from "../src/definition/agent-runner";
import type { IProgramBuild, ProgramBuildResult, UnitCompiled } from "../src/definition/program-build";
import type { IResources } from "../src/definition/resources";
import type { TaskFile } from "../src/graph";
import type { ActivityUsage } from "../src/activity";
import { noSpend, type StepMeasurements, type StepReported, type StepSpend } from "../src/graph";
import type { StepUse } from "../src/definition/outcome";
import { optionalField } from "../src/optional-field";
import { finishedChildrenCpuSeconds } from "./finished-children-cpu";

/**
 * Measures one step run on this worker: the worker process's CPU and memory while it ran, the CPU of the processes that
 * ended while it ran (`finishedChildrenCpuSeconds`), the spend of every agent run it made through the metered
 * `AgentRunner`, and the compiles of the metered `ProgramBuild`. The measured figures are the only ones in the run's
 * spend and usage: what the step reports of itself (`Workflow.withUsed`) is kept apart from them, so it can't change them.
 * A model call the step makes through its own `Resources` is one the meter sees but can't measure, and leaves the run's
 * usage incomplete, which is unknown and not 0.
 *
 * Both CPU figures are the whole process's between the step's start and its measurements. A worker loop runs one step at
 * a time, so they are that step's, with what the worker itself did around it; a process that runs two loops at once mixes
 * their steps' figures. A process the step started counts once it has ended and been waited for: one still running at the
 * end is left out, and one an earlier step left running counts in the step during which it ends.
 */
export class StepMeter {
  private readonly usage: ActivityUsage[] = [];
  private usageIncomplete = false;
  private spend: StepSpend = noSpend;
  private maybeAgent = Option.none<string>();
  private transcripts: Array<TaskFile> = [];
  private readonly cpuAtStart = process.cpuUsage();
  private readonly maybeChildCpuAtStart: Option.Option<number>;
  private peakRssBytes = process.memoryUsage().rss;

  /** `childCpuSeconds` reads the CPU of this process's ended children; a test gives a system that can't say. */
  constructor(private readonly childCpuSeconds: () => Option.Option<number> = finishedChildrenCpuSeconds) {
    this.maybeChildCpuAtStart = childCpuSeconds();
  }

  /** The organization's agent runner, with every run's spend and agent added to this meter. */
  meteredAgentRunner(inner: IAgentRunner): IAgentRunner {
    const add = (result: AgentRunResult) => this.addAgentRun(result);
    return {
      // It is bound already, where the step's model is one.
      maybeForResource: Option.none(),
      *run(input: AgentRunInput) {
        const result: AgentRunResult = yield* inner.run(input);
        add(result);
        return result;
      },
    };
  }

  /** The organization's program build, with every build's compiled functions added to this meter's compiles. */
  meteredProgramBuild(inner: IProgramBuild): IProgramBuild {
    const add = (compiles: number) => {
      this.spend = { ...this.spend, compiles: this.spend.compiles + compiles };
    };
    return {
      *build(input: { readonly changedFunctions: ReadonlyArray<string> }) {
        const result: ProgramBuildResult = yield* inner.build(input);
        add(result.functions.compiled);
        return result;
      },
      *compileUnit(input: { readonly address: number }) {
        const result: UnitCompiled = yield* inner.compileUnit(input);
        add(1);
        return result;
      },
    };
  }

  /**
   * The step's own resource calls, where a call to a model resource (`isModel`) leaves this run's usage incomplete: the
   * connector's answer is the provider's, which the meter doesn't read, so what the call spent is unknown. A call refused
   * before it reached a connector spent nothing; one that got no answer may have, and counts as one that did.
   */
  meteredResources(inner: IResources, isModel: (resource: string) => boolean): IResources {
    const unmeasured = (resource: string) => {
      if (isModel(resource)) this.usageIncomplete = true;
    };
    return {
      *call(input: Parameters<IResources["call"]>[0]) {
        const answered = yield* Effect.result(Effect.gen(() => inner.call(input)));
        if (Result.isSuccess(answered)) {
          unmeasured(input.resource);
          return answered.success;
        }
        if (answered.failure._tag === "ResourceCallFailed") unmeasured(input.resource);
        return yield* Effect.fail(answered.failure);
      },
    };
  }

  private addAgentRun(result: AgentRunResult) {
    const charges = Option.getOrElse(result.maybeUsage, () => []);
    this.usage.push(...charges);
    if (charges.length === 0) this.usageIncomplete = true;
    this.spend = {
      fresh: this.spend.fresh + result.spend.fresh,
      cacheWrite: this.spend.cacheWrite + result.spend.cacheWrite,
      cacheRead: this.spend.cacheRead + result.spend.cacheRead,
      output: this.spend.output + result.spend.output,
      requests: this.spend.requests + result.spend.requests,
      costUsd: this.spend.costUsd + result.spend.costUsd,
      compiles: this.spend.compiles,
    };
    this.maybeAgent = Option.some(result.agent);
    this.transcripts = [...this.transcripts, result.transcript];
  }

  /**
   * The step's figures so far. The compiles and usage the step reported go in `reported`, present only when it reported
   * some, and never into the measured spend and usage. What a step reports of its processes' CPU (the deprecated
   * `StepUse.childCpuSeconds`) is ignored: that figure is measured here, and left out where it can't be.
   */
  measurements(input: { readonly files: ReadonlyArray<string>; readonly reported: StepUse; readonly maybeFingerprint: Option.Option<string> }) {
    return Effect.sync((): StepMeasurements => {
      const cpu = process.cpuUsage(this.cpuAtStart);
      const maybeChildCpu = Option.zipWith(this.childCpuSeconds(), this.maybeChildCpuAtStart, (now, atStart) => Math.max(0, now - atStart));
      this.peakRssBytes = Math.max(this.peakRssBytes, process.memoryUsage().rss);
      const reported: StepReported = {
        ...(input.reported.compiles > 0 ? { compiles: input.reported.compiles } : {}),
        ...(input.reported.usage.length > 0 ? { usage: [...input.reported.usage] } : {}),
      };
      return {
        ...(this.usage.length > 0 ? { usage: [...this.usage] } : {}),
        ...(this.usageIncomplete ? { usageIncomplete: true } : {}),
        ...(input.reported.compiles > 0 || input.reported.usage.length > 0 ? { reported } : {}),
        spend: this.spend,
        used: {
          ownCpuSeconds: (cpu.user + cpu.system) / 1_000_000,
          ...optionalField("childCpuSeconds", maybeChildCpu),
          peakMemoryMb: this.peakRssBytes / (1024 * 1024),
          filesWritten: input.files.length,
        },
        files: [...input.files],
        transcripts: [...this.transcripts],
        ...optionalField("fingerprint", input.maybeFingerprint),
        ...optionalField("agent", this.maybeAgent),
      };
    });
  }
}
