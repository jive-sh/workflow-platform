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

/**
 * The level `path` opens. A part that opens nothing stops there: the level above it is shown, and the part is named. A path
 * that begins with the top workflow's own name (`/workflows/Decompile game/Match the original`) opens what follows it, and
 * its links are the path without it: the top's address is `/`.
 */
export const drillLevel = (view: Pick<WorkflowsView, 'top' | 'workflows' | 'outermost' | 'system'>, asked: ReadonlyArray<string>): DrillLevel => {
  const path = asked[0] === view.top.name && !view.top.steps.some((s) => s.name === asked[0]) ? asked.slice(1) : asked;
  const workflows = new Map(view.workflows.map((w) => [w.name, w]));
  let level: DrillLevel = { crumbs: [{ name: view.top.name, path: [] }], name: view.top.name, description: view.top.description, steps: view.top.steps, workflow: workflows.get(view.top.name) ?? null, notFound: null };
  // A path may begin at one of the other workflows no workflow has as a step, a top of its own: the app's, or the platform's.
  const otherTop = path[0] === undefined || level.steps.some((s) => s.name === path[0]) || ![...view.outermost, ...view.system].includes(path[0]) ? undefined : workflows.get(path[0]);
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

/**
 * A WORKFLOW AND EVERY WORKFLOW UNDER IT, AT ANY DEPTH, through its steps that are workflows, each once, the workflow first
 * and the rest in the order its steps reach them: what its tasks over time are drawn from. On Decompile game's page, only
 * its own steps were read, its parts, none of which records tasks, and Decompile, which does, two levels down, was missed. Pure.
 */
export const workflowsUnder = (view: Pick<WorkflowsView, 'workflows'>, workflow: string): ReadonlyArray<WorkflowView> => {
  const byName = new Map(view.workflows.map((w) => [w.name, w]));
  const out: WorkflowView[] = [];
  const visit = (name: string) => {
    const w = byName.get(name);
    if (w === undefined || out.includes(w)) return;
    out.push(w);
    for (const s of w.steps) if (s.workflow !== null) visit(s.workflow);
  };
  visit(workflow);
  return out;
};

/** What a step is and how it runs, in the words its row shows: a sub-workflow step says only that, its own steps say how they run. */
export const kindWords = (step: Pick<StepSummary, 'kind' | 'runs'>): string => (step.runs === null ? step.kind : `${step.kind} · ${step.runs}`);
