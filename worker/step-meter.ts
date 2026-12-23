import { Effect, Option } from "effect"
import type { AgentRunInput, AgentRunResult, IAgentRunner } from "../src/definition/agent-runner"
import type { IProgramBuild, ProgramBuildResult, UnitCompiled } from "../src/definition/program-build"
import type { TaskFile } from "../src/graph"
import type { ActivityUsage } from "../src/activity"
import { noSpend, type StepMeasurements, type StepSpend } from "../src/graph"

/**
 * Measures one step run on this worker: the worker process's CPU and memory while it ran, and the spend of every agent
 * run it made through the metered `AgentRunner`. Steps that start processes or compile report those themselves.
 */
export class StepMeter {
  private readonly usage: ActivityUsage[] = []
  private usageIncomplete = false
  private spend: StepSpend = noSpend
  private agent: string | undefined = undefined
  private transcripts: Array<TaskFile> = []
  private readonly cpuAtStart = process.cpuUsage()
  private peakRssBytes = process.memoryUsage().rss

  /** The organization's agent runner, with every run's spend and agent added to this meter. */
  meteredAgentRunner(inner: IAgentRunner): IAgentRunner {
    const meter = this
    return {
      *run(input: AgentRunInput) {
        const result: AgentRunResult = yield* inner.run(input)
        meter.addAgentRun(result)
        return result
      },
    }
  }

  /** The organization's program build, with every build's compiled functions added to this meter's compiles. */
  meteredProgramBuild(inner: IProgramBuild): IProgramBuild {
    const meter = this
    return {
      *build(input: { readonly changedFunctions: ReadonlyArray<string> }) {
        const result: ProgramBuildResult = yield* inner.build(input)
        meter.spend = { ...meter.spend, compiles: meter.spend.compiles + result.functions.compiled }
        return result
      },
      *compileUnit(input: { readonly address: number }) {
        const result: UnitCompiled = yield* inner.compileUnit(input)
        meter.spend = { ...meter.spend, compiles: meter.spend.compiles + 1 }
        return result
      },
    }
  }

  private addAgentRun(result: AgentRunResult) {
    if (result.usage?.length) this.usage.push(...result.usage)
    else this.usageIncomplete = true
    this.spend = {
      fresh: this.spend.fresh + result.spend.fresh,
      cacheWrite: this.spend.cacheWrite + result.spend.cacheWrite,
      cacheRead: this.spend.cacheRead + result.spend.cacheRead,
      output: this.spend.output + result.spend.output,
      requests: this.spend.requests + result.spend.requests,
      costUsd: this.spend.costUsd + result.spend.costUsd,
      compiles: this.spend.compiles,
    }
    this.agent = result.agent
    this.transcripts = [...this.transcripts, result.transcript]
  }

  /** The step's figures so far, with what the step itself reported about processes it started. */
  measurements(input: {
    readonly files: ReadonlyArray<string>
    readonly reported: { readonly childCpuSeconds?: number; readonly compiles?: number; readonly usage?: readonly ActivityUsage[] }
    readonly fingerprint: Option.Option<string>
  }) {
    return Effect.sync((): StepMeasurements => {
      const cpu = process.cpuUsage(this.cpuAtStart)
      const usage = [...this.usage, ...(input.reported.usage ?? [])]
      this.peakRssBytes = Math.max(this.peakRssBytes, process.memoryUsage().rss)
      return {
        ...(usage.length ? { usage } : {}),
        ...(this.usageIncomplete ? { usageIncomplete: true } : {}),
        spend: { ...this.spend, compiles: this.spend.compiles + (input.reported.compiles ?? 0) },
        used: {
          ownCpuSeconds: (cpu.user + cpu.system) / 1_000_000,
          childCpuSeconds: input.reported.childCpuSeconds ?? 0,
          peakMemoryMb: this.peakRssBytes / (1024 * 1024),
          filesWritten: input.files.length,
        },
        files: [...input.files],
        transcripts: [...this.transcripts],
        ...(Option.isSome(input.fingerprint) ? { fingerprint: input.fingerprint.value } : {}),
        ...(this.agent !== undefined ? { agent: this.agent } : {}),
      }
    })
  }
}
