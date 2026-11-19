/**
 * WHERE WORK FLOWS BETWEEN WORKFLOWS: the edges of a project's DAG of workflows, and each workflow's place in its pipeline.
 * Built from what the platform knows and nothing written for the page:
 *
 *   feeds        a workflow declares the other among those whose results it works on (`fedBy`);
 *   sends back   a step of a workflow returned a task of one upstream of it, through feeds, to that one's queue (`requeue`);
 *   gives input  it returned to its queue a task of one that is not upstream of it, with no feed declared between them;
 *   waits on     its list puts tasks on a wait that names another workflow (`PendingWork.waits`), not the one that feeds it:
 *                the list's own words say why (`why`).
 *
 * Its place: its stage (the project's phases, in order), then how many feeds lead into it within its stage. Pure.
 */
import type { ListedWait, ReturnedBetween } from '../storage/task-store';

export type FlowKind = 'feeds' | 'sends back' | 'gives input' | 'waits on';

/** One edge: work going from one workflow to another. */
export interface WorkflowFlow {
  readonly from: string;
  readonly to: string;
  readonly kind: FlowKind;
  /** Whether a declaration says it (`fedBy`); a recorded one only is not declared. */
  readonly declared: boolean;
  /** The returns to the queue recorded along it, and the last one's time; 0 and none where none was recorded. */
  readonly notes: number;
  readonly last: number | null;
  /** Along a `waits on` edge: the tasks waiting, and the list's words for the wait; 0 and none on any other. */
  readonly waiting: number;
  readonly why: string | null;
}

/** A workflow's place in its pipeline: its stage's index, then its depth within the stage through feeds. */
export interface PipelinePlace {
  readonly workflow: string;
  readonly stage: number;
  readonly depth: number;
}

/** Whether `to` reaches `from` through `feeds`: work goes from `to`, by way of others, to `from`. */
const reaches = (feeds: ReadonlyArray<{ readonly from: string; readonly to: string }>, start: string, target: string): boolean => {
  const seen = new Set<string>([start]);
  const next = [start];
  while (next.length > 0) {
    const at = next.pop()!;
    for (const f of feeds) {
      if (f.from !== at || seen.has(f.to)) continue;
      if (f.to === target) return true;
      seen.add(f.to);
      next.push(f.to);
    }
  }
  return false;
};

export const workflowFlows = (input: {
  readonly declared: ReadonlyArray<{ readonly name: string; readonly fedBy?: ReadonlyArray<string> }>;
  readonly returned: ReadonlyArray<ReturnedBetween>;
  readonly waits: ReadonlyArray<ListedWait>;
}): ReadonlyArray<WorkflowFlow> => {
  const names = new Set(input.declared.map((d) => d.name));
  const recorded = (from: string, to: string) => input.returned.find((n) => n.from === from && n.to === to);
  const feeds = input.declared.flatMap((d) => (d.fedBy ?? []).filter((f) => names.has(f) && f !== d.name).map((f) => ({ from: f, to: d.name })));
  const declaredFlows: ReadonlyArray<WorkflowFlow> = feeds.map((f) => {
    const r = recorded(f.from, f.to);
    return { from: f.from, to: f.to, kind: 'feeds', declared: true, notes: r?.notes ?? 0, last: r?.last ?? null, waiting: 0, why: null };
  });
  const recordedOnly: ReadonlyArray<WorkflowFlow> = input.returned
    .filter((n) => names.has(n.from) && names.has(n.to) && !feeds.some((f) => f.from === n.from && f.to === n.to))
    .map((n) => ({ from: n.from, to: n.to, kind: reaches(feeds, n.to, n.from) ? 'sends back' : 'gives input', declared: false, notes: n.notes, last: n.last, waiting: 0, why: null }));
  // A wait on the workflow that feeds it is that feed's work still to come, drawn as the feed; one on another is an edge.
  const waitedOn: ReadonlyArray<WorkflowFlow> = input.waits
    .filter((w) => names.has(w.on) && w.on !== w.workflow && !feeds.some((f) => f.from === w.on && f.to === w.workflow))
    .map((w) => ({ from: w.workflow, to: w.on, kind: 'waits on', declared: false, notes: 0, last: null, waiting: w.tasks, why: w.label }));
  return [...declaredFlows, ...recordedOnly, ...waitedOn];
};

/** Each workflow's place: its stage by `stageOf` in `stages`' order (one not among them after them), then its depth there. */
export const pipelinePlaces = (input: {
  readonly workflows: ReadonlyArray<{ readonly name: string; readonly stage: string }>;
  readonly stages: ReadonlyArray<string>;
  readonly flows: ReadonlyArray<WorkflowFlow>;
}): ReadonlyArray<PipelinePlace> => {
  const stageIndex = (s: string) => (input.stages.includes(s) ? input.stages.indexOf(s) : input.stages.length);
  const stageOf = new Map(input.workflows.map((w) => [w.name, stageIndex(w.stage)]));
  // Forward work only: feeds, and input given to one not upstream. A send-back points against the pipeline.
  const forward = input.flows.filter((f) => f.kind !== 'sends back');
  const depth = new Map<string, number>();
  const depthOf = (name: string, path: ReadonlySet<string>): number => {
    const known = depth.get(name);
    if (known !== undefined) return known;
    const into = forward.filter((f) => f.to === name && !path.has(f.from) && stageOf.get(f.from) === stageOf.get(name));
    const d = into.length === 0 ? 0 : Math.max(...into.map((f) => depthOf(f.from, new Set([...path, name])) + 1));
    depth.set(name, d);
    return d;
  };
  return input.workflows.map((w) => ({ workflow: w.name, stage: stageIndex(w.stage), depth: depthOf(w.name, new Set()) }));
};
