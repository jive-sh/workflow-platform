/**
 * THE AGENT CLAIMS: one record per run that claims agents (`steps.ts` `agentsClaimedBy`), written only by the step definer
 * at the run's first agent step and as the run ends. Alex, 2026-11-22: "a subworkflow write C claims one on decompiles
 * agents so while that task's own workflow is doing all these different things, some are agentic steps and deterministic
 * steps but as that's going on decompile is down one agent."
 *
 * A claim counts against the agents' limit of the workflow at the top of its run (`top`): Write C's against Decompile's. It
 * holds from its start to its end, every step of its run between, and through a handover or a crash: an interrupted run
 * resumes and keeps it. It counts only while the run at its top is unfinished in the engine, so a claim whose end was
 * never written (a write that failed) stops counting when that run ends, and nothing sweeps the table to recover it.
 *
 * An interface, as the step records are (`step-records.ts`): `sqlite-store.ts` keeps them in the project's one database,
 * in `agent_claims`.
 */
import type { Effect } from 'effect';
import type { StorageError } from './storage-error';

/** A run and its workflow. */
export interface RunOf {
  readonly run: string;
  readonly workflow: string;
}

/** One claim as stored. */
export interface AgentClaim {
  readonly run: string;
  readonly workflow: string;
  /** The run at the top of its run, whose workflow's agents' limit it counts against. */
  readonly top: RunOf;
  /** How many agents it claims. */
  readonly agents: number;
  /** When it started, unix seconds. */
  readonly started: number;
  /** When it ended, unix seconds; none while it holds. */
  readonly ended: number | null;
  /** How its run ended: `success`, `failure`; none while it holds. */
  readonly outcome: string | null;
}

/** What taking a claim gave: it was taken, or the limit had no room for it; or nothing was written, with no store. */
export type ClaimTaken = 'taken' | 'no room' | 'not recorded';

export interface AgentClaims {
  /**
   * TAKES A CLAIM FOR `run`, IN ONE STATEMENT, where the claims held against `top.workflow` leave room for `agents` more
   * under `limit`: the open claims whose top run is one of `liveTopRuns` (the engine's unfinished runs of that workflow),
   * this run's own left out. With no limit (`null`) it is always taken. Two processes taking at once cannot both fit in
   * the last place.
   */
  readonly takeAgentClaim: (r: { readonly run: string; readonly workflow: string; readonly top: RunOf; readonly agents: number; readonly limit: number | null; readonly liveTopRuns: ReadonlyArray<string> }) => Effect.Effect<ClaimTaken, StorageError>;
  /** Whether `run`, or a run above it (one whose sub-workflow step started it, at any depth), holds a claim now. */
  readonly claimHeldAtOrAbove: (run: string) => Effect.Effect<boolean, StorageError>;
  /** Ends every claim `run` holds, with how its run ended: the claims it ended, each with its top. */
  readonly endAgentClaims: (r: { readonly run: string; readonly outcome: string }) => Effect.Effect<ReadonlyArray<AgentClaim>, StorageError>;
  /** Every claim not ended, oldest first; whether each still counts is its top run's (`AgentClaims` above). */
  readonly openAgentClaims: () => Effect.Effect<ReadonlyArray<AgentClaim>, StorageError>;
  /** Every claim that started since `since`, or is still open, oldest first: what a time chart draws. */
  readonly agentClaimsSince: (since: number) => Effect.Effect<ReadonlyArray<AgentClaim>, StorageError>;
}

/** The claims that count now: open, with their top run unfinished in the engine (`live`). Pure. */
export const claimsCounting = (open: ReadonlyArray<AgentClaim>, live: ReadonlySet<string>): ReadonlyArray<AgentClaim> =>
  open.filter((c) => c.ended === null && live.has(c.top.run));
