import { Effect, Option } from "effect"
import type { AgentRunInput, AgentRunResult, IAgentRunner } from "../src/definition/agent-runner"
import type { IProgramBuild, ProgramBuildResult, UnitCompiled } from "../src/definition/program-build"
import type { TaskFile } from "../src/graph"
import type { ActivityUsage } from "../src/activity"
import { noSpend, type StepMeasurements, type StepSpend } from "../src/graph"
import type { StepOutcome } from "../src/definition/step"
import { optionalField } from "../src/optional-field"

/** What a step measured of the processes it started. */
export type ReportedUse = Pick<StepOutcome<string, unknown>, "used">

/**
 * Measures one step run on this worker: the worker process's CPU and memory while it ran, and the spend of every agent
 * run it made through the metered `AgentRunner`. Steps that start processes or compile report those themselves.
 */
export class StepMeter {
  private readonly usage: ActivityUsage[] = []
  private usageIncomplete = false
  private spend: StepSpend = noSpend
  private maybeAgent = Option.none<string>()
  private transcripts: Array<TaskFile> = []
  private readonly cpuAtStart = process.cpuUsage()
  private peakRssBytes = process.memoryUsage().rss

  /** The organization's agent runner, with every run's spend and agent added to this meter. */
  meteredAgentRunner(inner: IAgentRunner): IAgentRunner {
    const add = (result: AgentRunResult) => this.addAgentRun(result)
    return {
      *run(input: AgentRunInput) {
        const result: AgentRunResult = yield* inner.run(input)
        add(result)
        return result
      },
    }
  }

  /** The organization's program build, with every build's compiled functions added to this meter's compiles. */
  meteredProgramBuild(inner: IProgramBuild): IProgramBuild {
    const add = (compiles: number) => {
      this.spend = { ...this.spend, compiles: this.spend.compiles + compiles }
    }
    return {
      *build(input: { readonly changedFunctions: ReadonlyArray<string> }) {
        const result: ProgramBuildResult = yield* inner.build(input)
        add(result.functions.compiled)
        return result
      },
      *compileUnit(input: { readonly address: number }) {
        const result: UnitCompiled = yield* inner.compileUnit(input)
        add(1)
        return result
      },
    }
  }

  private addAgentRun(result: AgentRunResult) {
    const charges = Option.getOrElse(Option.fromUndefinedOr(result.usage), () => [])
    this.usage.push(...charges)
    if (charges.length === 0) this.usageIncomplete = true
    this.spend = {
      fresh: this.spend.fresh + result.spend.fresh,
      cacheWrite: this.spend.cacheWrite + result.spend.cacheWrite,
      cacheRead: this.spend.cacheRead + result.spend.cacheRead,
      output: this.spend.output + result.spend.output,
      requests: this.spend.requests + result.spend.requests,
      costUsd: this.spend.costUsd + result.spend.costUsd,
      compiles: this.spend.compiles,
    }
    this.maybeAgent = Option.some(result.agent)
    this.transcripts = [...this.transcripts, result.transcript]
  }

  /** The step's figures so far, with what the step itself reported about processes it started. */
  measurements(input: {
    readonly files: ReadonlyArray<string>
    readonly reported: ReportedUse
    readonly maybeFingerprint: Option.Option<string>
  }) {
    return Effect.sync((): StepMeasurements => {
      const cpu = process.cpuUsage(this.cpuAtStart)
      const maybeUsed = Option.fromUndefinedOr(input.reported.used)
      const figure = (name: "childCpuSeconds" | "compiles") =>
        Option.getOrElse(Option.flatMap(maybeUsed, (used) => Option.fromUndefinedOr(used[name])), () => 0)
      const usage = [...this.usage, ...Option.getOrElse(Option.flatMap(maybeUsed, (used) => Option.fromUndefinedOr(used.usage)), () => [])]
      this.peakRssBytes = Math.max(this.peakRssBytes, process.memoryUsage().rss)
      return {
        ...(usage.length > 0 ? { usage } : {}),
        ...(this.usageIncomplete ? { usageIncomplete: true } : {}),
        spend: { ...this.spend, compiles: this.spend.compiles + figure("compiles") },
        used: {
          ownCpuSeconds: (cpu.user + cpu.system) / 1_000_000,
          childCpuSeconds: figure("childCpuSeconds"),
          peakMemoryMb: this.peakRssBytes / (1024 * 1024),
          filesWritten: input.files.length,
        },
        files: [...input.files],
        transcripts: [...this.transcripts],
        ...optionalField("fingerprint", input.maybeFingerprint),
        ...optionalField("agent", this.maybeAgent),
      }
    })
  }
}
