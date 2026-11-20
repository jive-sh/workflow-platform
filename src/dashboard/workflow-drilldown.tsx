'use client';

/**
 * THE DRILL-DOWN'S TWO PARTS: the breadcrumb of the workflows opened, each a link back up, and one workflow's own steps,
 * each with its kind in words, a sub-workflow step a link that opens that workflow's view (`drilldown.ts`).
 */
import { Fragment, type ReactNode } from 'react';
import type { StepRunsNow, WorkflowRunsNow } from '../views/runs-now';
import type { StepSummary, WorkflowView } from '../views/workflows-view';
import { kindWords, type Crumb } from './drilldown';
import { addendLabel, queueSum } from './queue-table';

/** The path opened, top first: every part but the last a link to its level, the last the page's title; `after` follows it. */
export function Breadcrumb({ crumbs, hrefOf, after }: { readonly crumbs: ReadonlyArray<Crumb>; readonly hrefOf: (path: ReadonlyArray<string>) => string; readonly after?: ReactNode }) {
  return (
    <nav className="wp-crumbs" aria-label="Workflows opened, top first">
      {crumbs.map((c, i) => (
        <Fragment key={c.path.join('/')}>
          {i === 0 ? null : <span className="wp-crumb-sep" aria-hidden="true">›</span>}
          {i === crumbs.length - 1 ? <span className="wp-crumb-here" aria-current="page">{c.name}</span> : <a href={hrefOf(c.path)}>{c.name}</a>}
        </Fragment>
      ))}
      {after}
    </nav>
  );
}

/** A sub-workflow's tasks on one line, as an addition: every category, then their total. */
const tasksLine = (queue: NonNullable<WorkflowView['queue']>, queuedNeedingAnAgent: WorkflowView['queuedNeedingAnAgent']): string => {
  const sum = queueSum(queue, queuedNeedingAnAgent);
  return `${sum.addends.map((a) => `${a.text} ${addendLabel(a)}`).join(' + ')} = ${sum.totalText}`;
};

/** A sub-workflow's runs now against its run limit, in words. */
const runsLine = (w: WorkflowView, runs: WorkflowRunsNow | undefined): string => {
  const going = runs?.runs ?? 0;
  const limit = w.limits === null ? '' : w.limits.runs === null ? ', no run limit' : `, run limit ${w.limits.runs}`;
  return `${going === 0 ? 'no run going' : `${going} run${going === 1 ? '' : 's'} going`}${limit}`;
};

/** Where runs are in a step now, in words; nothing with none. */
const inStepLine = (s: StepRunsNow | undefined): string | null => {
  if (s === undefined || (s.inStep === 0 && s.waitingAfter === 0)) return null;
  return [...(s.inStep > 0 ? [`${s.inStep} run${s.inStep === 1 ? '' : 's'} in it now`] : []), ...(s.waitingAfter > 0 ? [`${s.waitingAfter} just past it`] : [])].join(', ');
};

export interface StepListProps {
  readonly steps: ReadonlyArray<StepSummary>;
  /** The path of the level these steps belong to. */
  readonly path: ReadonlyArray<string>;
  readonly hrefOf: (path: ReadonlyArray<string>) => string;
  /** A sub-workflow step's workflow, for its tasks and runs. */
  readonly workflowOf: (name: string) => WorkflowView | undefined;
  readonly runsOf: (workflow: string) => WorkflowRunsNow | undefined;
  /** This level's own runs, by step; none at the top. */
  readonly runs: WorkflowRunsNow | undefined;
  /** A heading the steps under it share (a stage of the project); none where the level has none. */
  readonly groupOf?: (step: StepSummary) => ReactNode | null;
  readonly groupKey?: (step: StepSummary) => string | null;
}

export function StepList({ steps, path, hrefOf, workflowOf, runsOf, runs, groupOf, groupKey }: StepListProps) {
  if (steps.length === 0) return <p className="wp-line wp-mut">It declares no steps.</p>;
  return (
    <ol className="wp-drill-steps">
      {steps.map((s, i) => {
        const sub = s.workflow === null ? undefined : workflowOf(s.workflow);
        const group = groupKey?.(s) ?? null;
        const newGroup = group !== null && (i === 0 || groupKey?.(steps[i - 1]!) !== group);
        const inStep = inStepLine(runs?.steps.find((r) => r.step === s.name));
        return (
          <Fragment key={s.name}>
            {newGroup ? <li className="wp-drill-group">{groupOf?.(s)}</li> : null}
            <li className="wp-drill-step">
              <div className="wp-drill-head">
                {sub === undefined ? <span className="wp-drill-name">{s.name}</span> : <a className="wp-drill-name" href={hrefOf([...path, s.name])}>{s.name} ›</a>}
                <span className="wp-kind">{kindWords(s)}</span>
              </div>
              <div className="wp-drill-what wp-mut">{s.description}</div>
              {sub === undefined || sub.queue === null ? null : <div className="wp-drill-figures">{tasksLine(sub.queue, sub.queuedNeedingAnAgent)}</div>}
              {sub === undefined ? null : <div className="wp-drill-figures wp-mut">{runsLine(sub, runsOf(sub.name))}</div>}
              {inStep === null ? null : <div className="wp-drill-figures">{inStep}</div>}
            </li>
          </Fragment>
        );
      })}
    </ol>
  );
}
