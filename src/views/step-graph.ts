/**
 * EACH WORKFLOW'S STEP GRAPH WITH THE WINDOW'S RUNS ON IT. The graph is the workflow's own declaration (`StepEdge` in
 * `steps.ts`); the runs are its step records' moves (`StepRecords.stepEdgesSince`). A move the graph does not
 * declare is listed as undeclared, never added to it. Pure, so it is tested alone.
 */
import type { LastStepNow, StepEdgeTaken } from '../storage/step-records';
import { A_STEP_FAILS, isRetry, RUN_ENDS, RUN_STARTS, type StepEdge } from '../graph';
import type { StepDeclaration, StepRuns } from '../steps';

/** A step-to-step edge of a workflow's graph, and how many runs took it in the window. */
export interface GraphEdge {
  readonly from: string;
  readonly to: string;
  readonly when: string;
  readonly runs: number;
}

/** A workflow's declared graph with the window's runs on it, and the moves it does not declare. */
export interface WorkflowGraph {
  readonly workflow: string;
  /** False until the workflow declares its graph: then `edges` is empty and a page says so. */
  readonly declared: boolean;
  readonly steps: ReadonlyArray<{ readonly name: string; readonly runs: StepRuns | null; readonly description: string; readonly workflow: string | null }>;
  readonly edges: ReadonlyArray<GraphEdge>;
  readonly undeclared: ReadonlyArray<{ readonly from: string; readonly to: string; readonly runs: number }>;
}

/** What of a declaration the graph reads. */
interface Declared {
  readonly name: string;
  readonly steps: () => ReadonlyArray<Pick<StepDeclaration, 'name' | 'runs' | 'description' | 'workflow'>>;
  readonly graph?: (() => ReadonlyArray<StepEdge>) | undefined;
}

export const workflowGraphs = (input: {
  readonly declared: ReadonlyArray<Declared>;
  readonly taken: ReadonlyArray<StepEdgeTaken>;
  readonly lasts: ReadonlyArray<LastStepNow>;
  /** Runs not ended: their last step has no edge to the end yet. */
  readonly going: ReadonlySet<string>;
}): ReadonlyArray<WorkflowGraph> =>
  input.declared.map((d) => {
    const graph = d.graph?.() ?? [];
    const runs = new Map(graph.map((e) => [`${e.from}\u0000${e.to}`, 0]));
    const undeclared = new Map<string, { from: string; to: string; runs: number }>();
    const count = (from: string, failed: boolean, to: string, n: number) => {
      if (isRetry({ step: from, failed }, to)) return;
      const exact = `${from}\u0000${to}`;
      const onFailure = `${A_STEP_FAILS}\u0000${to}`;
      const key = runs.has(exact) ? exact : failed && runs.has(onFailure) ? onFailure : null;
      if (key !== null) {
        runs.set(key, (runs.get(key) ?? 0) + n);
        return;
      }
      const shown = { from: failed ? `${from} (failed)` : from, to };
      const k = `${shown.from}\u0000${to}`;
      undeclared.set(k, { ...shown, runs: (undeclared.get(k)?.runs ?? 0) + n });
    };
    for (const e of input.taken) if (e.workflow === d.name) count(e.from ?? RUN_STARTS, e.fromFailed, e.to, e.runs);
    for (const l of input.lasts) if (l.workflow === d.name && !input.going.has(l.run)) count(l.step, l.failed, RUN_ENDS, 1);
    return {
      workflow: d.name,
      declared: d.graph !== undefined,
      steps: d.steps().map((s) => ({ name: s.name, runs: s.runs, description: s.description, workflow: s.workflow ?? null })),
      edges: graph.map((e) => ({ ...e, runs: runs.get(`${e.from}\u0000${e.to}`) ?? 0 })),
      undeclared: [...undeclared.values()].sort((a, b) => b.runs - a.runs),
    };
  });
