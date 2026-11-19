/**
 * WHERE A PAGE IS IN THE DRILL-DOWN: the top workflow, then each sub-workflow step opened below it. Alex, 2026-11-19:
 * "ideally when i click into a workflow's step i get a drilldown into the sub workflow. then the [top] shows a breadcrumb
 * list of the drilled down workflows".
 *
 * A path is the names of the sub-workflow steps opened, top first; the empty path is the top workflow. Each level has an
 * address of its own, so a level can be linked to and a browser's back button goes up one. Pure, with no React and no
 * JSX, so a test reads it without a page.
 */
import type { StepSummary, WorkflowView, WorkflowsView } from '../views/workflows-view';

/** One part of the breadcrumb: a workflow's name and the path that opens it. */
export interface Crumb {
  readonly name: string;
  readonly path: ReadonlyArray<string>;
}

/** The level a path opens: its breadcrumb, its steps, and its workflow (none at the top, which is the project's own). */
export interface DrillLevel {
  readonly crumbs: ReadonlyArray<Crumb>;
  readonly name: string;
  readonly description: string;
  readonly steps: ReadonlyArray<StepSummary>;
  readonly workflow: WorkflowView | null;
  /** The first part of the path that is no sub-workflow step of the level above it; none where every part opened. */
  readonly notFound: string | null;
}

/** The level `path` opens. A part that opens nothing stops there: the level above it is shown, and the part is named. */
export const drillLevel = (view: Pick<WorkflowsView, 'top' | 'groups'>, path: ReadonlyArray<string>): DrillLevel => {
  const workflows = new Map(view.groups.flatMap((g) => g.workflows).map((w) => [w.name, w]));
  let level: DrillLevel = { crumbs: [{ name: view.top.name, path: [] }], name: view.top.name, description: view.top.description, steps: view.top.steps, workflow: null, notFound: null };
  for (const [i, part] of path.entries()) {
    const step = level.steps.find((s) => s.name === part && s.workflow !== null);
    const workflow = step === undefined || step.workflow === null ? undefined : workflows.get(step.workflow);
    if (workflow === undefined) return { ...level, notFound: part };
    level = { crumbs: [...level.crumbs, { name: part, path: path.slice(0, i + 1) }], name: workflow.name, description: workflow.description, steps: workflow.steps, workflow, notFound: null };
  }
  return level;
};

/** What a step is and how it runs, in the words its row shows: a sub-workflow step says only that, its own steps say how they run. */
export const kindWords = (step: Pick<StepSummary, 'kind' | 'runs'>): string => (step.runs === null ? step.kind : `${step.kind} · ${step.runs}`);
