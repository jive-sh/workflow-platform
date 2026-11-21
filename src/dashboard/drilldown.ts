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

/** The level a path opens: its breadcrumb, its steps, and its workflow (none where the top is not declared). */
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
export const drillLevel = (view: Pick<WorkflowsView, 'top' | 'workflows' | 'outermost'>, path: ReadonlyArray<string>): DrillLevel => {
  const workflows = new Map(view.workflows.map((w) => [w.name, w]));
  let level: DrillLevel = { crumbs: [{ name: view.top.name, path: [] }], name: view.top.name, description: view.top.description, steps: view.top.steps, workflow: workflows.get(view.top.name) ?? null, notFound: null };
  // A path may begin at one of the other workflows no workflow has as a step, a top of its own.
  const otherTop = path[0] === undefined || level.steps.some((s) => s.name === path[0]) || !view.outermost.includes(path[0]) ? undefined : workflows.get(path[0]);
  if (otherTop !== undefined) level = { crumbs: [{ name: otherTop.name, path: [otherTop.name] }], name: otherTop.name, description: otherTop.description, steps: otherTop.steps, workflow: otherTop, notFound: null };
  for (const [i, part] of path.entries()) {
    if (i === 0 && otherTop !== undefined) continue;
    const step = level.steps.find((s) => s.name === part && s.workflow !== null);
    const workflow = step === undefined || step.workflow === null ? undefined : workflows.get(step.workflow);
    if (workflow === undefined) return { ...level, notFound: part };
    level = { crumbs: [...level.crumbs, { name: part, path: path.slice(0, i + 1) }], name: workflow.name, description: workflow.description, steps: workflow.steps, workflow, notFound: null };
  }
  return level;
};

/** What a step is and how it runs, in the words its row shows: a sub-workflow step says only that, its own steps say how they run. */
export const kindWords = (step: Pick<StepSummary, 'kind' | 'runs'>): string => (step.runs === null ? step.kind : `${step.kind} · ${step.runs}`);
