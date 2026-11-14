/**
 * A WORKFLOW'S STEP GRAPH, declared beside its steps: each edge a step that can follow another, with when it does in plain
 * words. Alex, 2026-11-12: "In a generic workflow dashboard, it should be clear what the DAG of steps is." A dashboard draws
 * it from this alone; a run that takes an edge its workflow did not declare fails in tests, and live it is said once.
 * Dependency-free, so a page can import it.
 */
export interface StepEdge {
  readonly from: string;
  readonly to: string;
  /** When a run takes it, in plain words: "the test proves it", "not proven, an agent budget left". */
  readonly when: string;
}

/** The ends of a graph: before a run's first step and after its last. */
export const RUN_STARTS = 'run starts';
export const RUN_ENDS = 'run ends';
/** An edge from any step, taken when that step fails. */
export const A_STEP_FAILS = 'a step fails';

/** A step done again after it failed (its own retry, as on a locked database) is that step still, not a move. */
export const isRetry = (last: { readonly step: string; readonly failed: boolean } | null, to: string): boolean => last !== null && last.failed && last.step === to;

/** Whether `graph` has the move from a run's last step (none before its first) to `to`. Pure. */
export const edgeDeclared = (graph: ReadonlyArray<StepEdge>, last: { readonly step: string; readonly failed: boolean } | null, to: string): boolean =>
  isRetry(last, to) || graph.some((e) => e.to === to && (last === null ? e.from === RUN_STARTS : e.from === last.step || (last.failed && e.from === A_STEP_FAILS)));
