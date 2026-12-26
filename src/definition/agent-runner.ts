import { Context, Data, type Effect, Option } from "effect";
import type { ActivityUsage } from "../activity";
import type { IResources } from "./resources";
import type { BoundResource, TaskFile } from "../graph";

export class AgentRunFailed extends Data.TaggedError("AgentRunFailed")<{ readonly cause: unknown }> {
  override get message() {
    return `the agent run failed: ${String(this.cause)}`;
  }
}

/**
 * What one agent run produced: its final answer, which agent (provider and model) ran it, and what it spent. Input
 * tokens are split the way providers price them; `requests` counts the API calls it made, and `costUsd` is what they
 * cost in US dollars at the prices of the agent that ran them: the runner knows the model, so it prices the run.
 */
export interface AgentRunResult {
  /** Attributable charges reported by this provider. None when billing or quota attribution is unavailable. */
  readonly maybeUsage: Option.Option<readonly ActivityUsage[]>;
  readonly output: string;
  readonly agent: string;
  /** The run's whole transcript, kept through the organization's `FileStore`; the step's record lists it. */
  readonly transcript: TaskFile;
  /** Whether the run stopped at its `maxTurns` before it answered; `output` is then empty, and its spend still counts. */
  readonly stoppedAtTurnLimit: boolean;
  readonly spend: {
    readonly fresh: number;
    readonly cacheWrite: number;
    readonly cacheRead: number;
    readonly output: number;
    readonly requests: number;
    readonly costUsd: number;
  };
}

/**
 * What an agent run may do besides answer. `none` (the default) answers in one turn with no tools. `reading` reads the
 * files of `folder` (read, search, list) for up to `maxTurns` turns and changes nothing. `working` also edits, writes
 * and runs commands there, with git refused; it may change only the files matching one of `mayWrite`, globs relative
 * to `folder`.
 */
export type AgentTools =
  | { readonly kind: "none" }
  | { readonly kind: "reading"; readonly folder: string; readonly maxTurns: number }
  | { readonly kind: "working"; readonly folder: string; readonly maxTurns: number; readonly mayWrite: ReadonlyArray<string> };

/** What a step asks of one agent run, with `...RUN_DEFAULTS` before it. */
export interface AgentRunInput {
  readonly maybeInstructions: Option.Option<string>;
  /**
   * Text that stays the same from run to run, such as a function's disassembly and its notes on a second try, sent after
   * the instructions so the provider reads it from its cache rather than charging for it fresh.
   */
  readonly maybeCached: Option.Option<string>;
  readonly prompt: string;
  readonly files: ReadonlyArray<TaskFile>;
  readonly tools: AgentTools;
}

/** An agent run that is told nothing but its prompt, and answers in one turn. */
export const RUN_DEFAULTS = { maybeInstructions: Option.none(), maybeCached: Option.none(), tools: { kind: "none" } } as const;

/** The connector a run of a step was given for its inference, by the resource the step names. */
export interface BoundInference {
  readonly resource: string;
  /** The model the run was given, for a step with a model group. */
  readonly maybeModel: Option.Option<string>;
  readonly binding: BoundResource;
  readonly resources: IResources;
}

/**
 * The interface a workflow's agent steps use to run an agent; the organization provides the implementation (which
 * model or provider, which machine, which credentials). The step says what the agent is told to be (`maybeInstructions`, its
 * system prompt), what it is asked, which of the task's files it may read, and which tools it may use where. The worker
 * adds every run's spend and transcript to the step's record.
 */
export interface IAgentRunner {
  /**
   * A runner using the selected connector for every inference request in this step. Its calls are scoped to this run and
   * resource. None for a runner that can't be bound to one, which a worker refuses for a step with a model group.
   */
  readonly maybeForResource: Option.Option<(input: BoundInference) => IAgentRunner>;
  run(input: AgentRunInput): Effect.fn.Return<AgentRunResult, AgentRunFailed>;
}

export class AgentRunner extends Context.Service<AgentRunner, IAgentRunner>()("AgentRunner") {}
