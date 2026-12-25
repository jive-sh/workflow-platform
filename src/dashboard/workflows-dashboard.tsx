'use client';

/**
 * THE GENERIC VIEW OF A PROJECT'S WORKFLOWS, A WORKFLOW AT A TIME (`drilldown.ts`): the page enters at the project's top
 * workflow and opens one sub-workflow step at a time, a breadcrumb saying where it is. Alex, 2026-11-21: "a workflow is a
 * workflow. stop building bespoke pages". So every workflow, at every depth, the top included, gets one page with the same
 * sections, in the same order, whatever kind of workflow it is (`WorkflowPage`): its tasks as an addition with its runs and
 * limits, its steps as a graph (`workflow-dag.tsx`), its tasks over time, why its tasks are blocked or need an agent,
 * what its runs gave and cost, and where its runs stopped. A section with nothing to show says so in a line.
 *
 * Above it, the same on every page: what the project gives of its machine and its agents' account (the CPU limit, the stop
 * of everything, the spending limit and usage). It reads the platform's two readings (`views/workflows-view.ts`) and runs
 * now (`views/runs-now.ts`). Uses React, which the host page brings.
 */
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import type { StepRunsNow, WorkflowRunsNow } from '../views/runs-now';
import type { StepFunnel } from '../views/step-funnel';
import type { SourceLink, StepCost, StepSummary, StepView, WorkflowFigures, WorkflowView, WorkflowsView } from '../views/workflows-view';
import type { StepTimes } from '../step-times';
import { TimeDistribution } from './time-distribution';
import { compact, duration, localTime, whenAgo } from '../views/format';
import { drillLevel, kindWords, workflowsUnder, type DrillLevel } from './drilldown';
import { QueueBar } from './queue-bar';
import { QueueChart } from './queue-chart';
import { Breadcrumb, WorkflowTitle } from './workflow-drilldown';
import { WorkflowDag, type StepBox } from './workflow-dag';
import { AgentUsageLine } from './agent-usage-line';
import type { AgentUsage } from './agent-usage';
import { MachineControls } from './machine-controls';
import { SpendingLimitControl } from './spending-limit-control';
import { modelWords } from './setting-words';
import { LimitControl, LimitLines, RetentionLines, RunsLines, type LimitName, type SetLimit, type SetSetting } from './limits-and-runs';

export type { LimitName, SetLimit, SetSetting };
import { runsGoingWords } from './run-doing-words';
import { browserTimer, pageVisibilityOf, pollWhileVisible } from './poll-while-visible';

/** What the page is given at each poll, all of it read at the request: every workflow, and where runs are now. */
export interface WorkflowsPageData {
  readonly view: WorkflowsView;
  readonly runsNow: ReadonlyArray<WorkflowRunsNow>;
  /**
   * The one CPU limit and the newest reading of what the project used (`CpuLimit`); `threads`, how many the machine has,
   * the most the limit can be set to.
   */
  readonly cpu: { readonly limit: number; readonly threads?: number; readonly use: { readonly at: number; readonly cores: number; readonly held: number; readonly waiting: number } | null };
  /** When everything was stopped by hand, unix seconds; none, or absent, while the project runs. */
  readonly stopped?: { readonly at: number } | null;
  /** What the agents' account has used of its limits (`agent-usage.ts`); absent where the project reads none. */
  readonly usage?: AgentUsage;
}

type WorkflowLimits = NonNullable<WorkflowView['limits']>;

/** What starts a workflow's runs, in words. */
const startsLine = (w: WorkflowView): string =>
  w.startsOn.kind === 'a step' ? `Runs as a step of ${w.startsOn.of.join(', ')}.`
    : w.startsOn.kind === 'its steps' ? 'Each of its steps is a workflow that runs on its own trigger.'
    : w.startsOn.kind === 'queue' ? 'Runs on its queue.'
    : w.startsOn.kind === 'inputs' ? `Runs when its inputs change: ${w.startsOn.says}.`
      : 'Runs on a timer or a request.';

/** Where the project stands against its one CPU limit, in words. */
const cpuLine = (cpu: WorkflowsPageData['cpu'], now: number): string =>
  cpu.use === null
    ? `CPU limit: ${cpu.limit} cores; no reading of what the project uses yet.`
    : `CPU: the project used ${cpu.use.cores.toFixed(1)} of its ${cpu.limit}-core limit at ${whenAgo(cpu.use.at, now)}; ${cpu.use.held} slot${cpu.use.held === 1 ? '' : 's'} held, ${cpu.use.waiting} waiting.`;

export interface WorkflowsDashboardProps {
  readonly data: WorkflowsPageData | null;
  /** Why the data could not be read, if it could not; the last data read stays shown. */
  readonly error: string | null;
  /** Where one workflow's figures are read from when it is opened (`WorkflowFigures`): the project's route for them. */
  readonly figuresUrl: (workflow: string) => string;
  /** Where one workflow's step times are read from (`StepTimes`); with none, no step shows its time distribution. */
  readonly timesUrl?: (workflow: string) => string;
  /** Where a definition's link goes, where the project has somewhere to show its source; with none, no link shows. */
  readonly sourceHref?: (source: SourceLink) => string;
  /** The project's own lines above everything: its title. */
  readonly header?: ReactNode;
  /** How the page sets a limit; with none the limits show without controls. */
  readonly setLimit?: SetLimit;
  /** How the page sets a retention setting at a level; with none the settings show without controls. */
  readonly setSetting?: SetSetting;
  /** Stores a new CPU limit; with none the limit shows without buttons (`machine-controls.tsx`). */
  readonly setCpuLimit?: (limit: number) => Promise<void>;
  /** Stops everything the project runs, and resumes it; with neither, no button shows. */
  readonly stopEverything?: () => Promise<void>;
  readonly resume?: () => Promise<void>;
  /** Stores a new spending limit, a whole percent of the week; with none the limit shows without buttons (`spending-limit-control.tsx`). */
  readonly setSpendingLimit?: (weekPercent: number) => Promise<void>;
  /**
   * THE DRILL-DOWN (`drilldown.ts`): the sub-workflow steps opened below the top workflow, top first, and each level's
   * address, which the host page routes back here as `path`.
   */
  readonly path: ReadonlyArray<string>;
  readonly hrefOf: (path: ReadonlyArray<string>) => string;
}

/** Polls a JSON route one request at a time, the next asked for when this one has answered, and none while the page is hidden (`poll-while-visible.ts`). */
export const usePolledJson = <A,>(url: string | null, everyMs: number): { readonly data: A | null; readonly error: string | null } => {
  const [data, setData] = useState<A | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    // No address, nothing to read: a part of the page the project gives no route for.
    if (url === null) return;
    return pollWhileVisible<A>({
      read: async () => {
        const r = await fetch(url, { cache: 'no-store' });
        if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
        return (await r.json()) as A;
      },
      everyMs,
      page: pageVisibilityOf(document),
      timer: browserTimer,
      onRead: (answer) => {
        if ('data' in answer) { setData(answer.data); setError(null); }
        else setError(answer.error);
      },
    });
  }, [url, everyMs]);
  return { data, error };
};

/** Where a step's runs are now, in words: "2 in it", "1 waiting after it since 5:04 AM · 3 min ago". */
const nowWords = (s: StepRunsNow | undefined, now: number): string => {
  if (s === undefined) return '';
  return [
    ...(s.inStep > 0 ? [`${s.inStep} run${s.inStep === 1 ? '' : 's'} in it`] : []),
    ...(s.waitingAfter > 0 ? [`${s.waitingAfter} after it${s.waitingSince === null ? '' : `, since ${whenAgo(s.waitingSince, now)}`}`] : []),
  ].join(', ');
};

/** What a step's calls cost in the window, in words: time, tokens (an agent step's), CPU, compiles and items. */
const costWords = (c: StepCost, agentic: boolean): string => [
  duration(c.seconds),
  ...(agentic ? [`${compact(c.inputTokens)} / ${compact(c.outputTokens)} tokens`] : []),
  `${duration(c.cpuSeconds)} CPU`,
  ...(c.compiles === 0 ? [] : [`${compact(c.compiles)} compiles`]),
  ...(c.items === 0 ? [] : [`${c.items.toLocaleString('en-US')} item${c.items === 1 ? '' : 's'}`]),
].join(' · ');

/**
 * A STEP'S OWN CALLS AS AN ADDITION, from its step records in the window (`StepCost`): in progress (its records still
 * open), failed, and done (ended without failing), adding up to its calls. Nothing records a task's status at a step, so
 * a step that is no workflow shows its calls, never its workflow's tasks. Pure.
 */
export const stepCalls = (c: StepCost): Readonly<Record<string, number>> => ({ 'in progress': c.open, failed: c.failed, done: c.calls - c.open - c.failed });

/** What its runs finished over the window, per run, per million tokens and per compile, with the window before beside it. */
const yieldLine = (w: WorkflowFigures, finishedWord: string | null): string => {
  const { now, before } = w.yields;
  if (now.runs === 0 && before.runs === 0) return `No run of its own in the last ${2 * w.hours} h.`;
  const word = finishedWord ?? 'finished';
  const trend = now.finished === before.finished ? 'the same as' : now.finished > before.finished ? 'up from' : 'down from';
  return `${now.finished.toLocaleString('en-US')} ${word} in ${now.runs.toLocaleString('en-US')} runs, ${trend} ${before.finished.toLocaleString('en-US')} in the ${before.runs.toLocaleString('en-US')} before: `
    + `${per(now.perRun)} a run, ${per(now.perMillionTokens)} per million tokens, ${per(now.perCompile)} a compile (before: ${per(before.perRun)}, ${per(before.perMillionTokens)}, ${per(before.perCompile)}).`;
};

/** A figure to two places, or "none" where there was nothing to divide by. */
const per = (n: number | null): string => (n === null ? 'none' : n === 0 ? '0' : n < 0.01 ? n.toPrecision(2) : n.toFixed(n >= 10 ? 0 : 2));

/** What a run of it costs: the median run's time, tokens, CPU (its processes' part) and compiles, and its costliest run. */
const runCostLine = (w: WorkflowFigures): string => {
  const c = w.runCosts;
  if (c.median === null) return 'No run of its own ended in the window.';
  const tokens = c.median.tokens === 0 ? '' : `, ${compact(c.median.tokens)} tokens`;
  const compiles = c.median.compiles === 0 ? '' : `, ${compact(c.median.compiles)} compiles`;
  const costliest = c.costliest === null ? '' : `; costliest ${duration(c.costliest.cpuSeconds)} of CPU, started ${localTime(c.costliest.started)}`;
  return `A run costs ${duration(c.median.seconds)}${tokens}, ${duration(c.median.cpuSeconds)} of CPU (${duration(c.median.childCpuSeconds)} in its processes)${compiles}, the median of ${c.runs.toLocaleString('en-US')} runs${costliest}.`;
};

/** Its steps' calls added up, in words. */
const totalLine = (w: WorkflowFigures, usesAgents: boolean): string =>
  w.total.calls === 0 ? `No step of its own was called in the last ${w.hours} h.`
    : `Its steps in all, last ${w.hours} h: ${w.total.calls.toLocaleString('en-US')} calls, ${w.total.failed.toLocaleString('en-US')} failed, ${costWords(w.total, usesAgents)}.`;

function FunnelTable({ funnel }: { readonly funnel: StepFunnel }) {
  if (funnel.runs === 0) return <p className="wp-line wp-mut">No run of its own began since {localTime(funnel.since)}.</p>;
  return (
    <>
      <p className="wp-line">
        {funnel.runs.toLocaleString('en-US')} run{funnel.runs === 1 ? '' : 's'} began since {localTime(funnel.since)}, {funnel.going.toLocaleString('en-US')} still going.
      </p>
      <div className="wp-tablewrap"><table className="wp-table">
        <thead><tr><th>step</th><th className="wp-r">reached</th><th className="wp-r">stopped here</th><th className="wp-r">finished here</th><th className="wp-r">median time</th></tr></thead>
        <tbody>
          {funnel.steps.map((s) => (
            <tr key={s.step} className={s.noneGotPast ? 'wp-bad' : ''}>
              <td>{s.step}{s.noneGotPast ? ' (none got past)' : ''}</td>
              <td className="wp-r">{s.reached.toLocaleString('en-US')}</td>
              <td className="wp-r">{s.stopped === 0 ? '' : s.stopped.toLocaleString('en-US')}</td>
              <td className="wp-r">{s.finished === 0 ? '' : s.finished.toLocaleString('en-US')}</td>
              <td className="wp-r">{s.medianSeconds === null ? '' : duration(s.medianSeconds)}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
      {funnel.mostStopped === null ? null : (
        <p className="wp-line">
          Most stopped at {funnel.mostStopped.step} ({funnel.mostStopped.stopped.toLocaleString('en-US')}):{' '}
          {funnel.mostStopped.reasons.map((r) => `${r.reason} (${r.runs})`).join('; ')}
          {funnel.mostStopped.otherRuns > 0 ? `; ${funnel.mostStopped.otherRuns} for other reasons` : ''}.
        </p>
      )}
    </>
  );
}

/** A workflow's runs and agents now, and its limits with their controls: what its box shows below its tasks. */
function WorkflowStatus({ workflow, runs, limits, setLimit }: { readonly workflow: WorkflowView; readonly runs: WorkflowRunsNow | undefined; readonly limits: WorkflowLimits | null; readonly setLimit: SetLimit | undefined }) {
  const going = runs?.runs ?? 0;
  const words = runsGoingWords({ runs: going, doing: runs?.doing ?? [], usesAgents: workflow.usesAgents, agentsLimit: limits?.agents ?? null });
  return (
    <div className="wp-node-status">
      <span className={going === 0 ? 'wp-mut' : ''} title="Each run going counted once, by its newest step record, read through a sub-workflow step to the run it started">{words}</span>
      {limits === null ? null : (
        <>
          <LimitControl workflow={workflow.name} limit="runs" value={limits.runs} isSet={limits.runsSet} setLimit={setLimit} />
          {limits.agents === null ? null : <LimitControl workflow={workflow.name} limit="agents" value={limits.agents} isSet setLimit={setLimit} />}
        </>
      )}
    </div>
  );
}

/**
 * The workflow whose tasks a workflow's box shows: its own where it records them; for one made of workflows, its main step's
 * (`StartsOn` `mainStep`), counted under that step's own workflow; none for any other.
 */
const tasksShownOf = (w: WorkflowView, workflowOf: (name: string) => WorkflowView | undefined): WorkflowView | null => {
  if (w.queue !== null) return w;
  const main = w.startsOn.kind === 'its steps' && w.startsOn.mainStep !== null ? workflowOf(w.startsOn.mainStep) : undefined;
  return main !== undefined && main.queue !== null ? main : null;
};

/** A workflow's tasks as an addition, a main step's named in its total ("tasks in Decompile"); or a line saying it records none. */
function Tasks({ workflow, workflowOf }: { readonly workflow: WorkflowView; readonly workflowOf: (name: string) => WorkflowView | undefined }) {
  const shown = tasksShownOf(workflow, workflowOf);
  return shown === null || shown.queue === null
    ? <p className="wp-line wp-mut">{noTasksWhy(workflow)}</p>
    : <QueueBar queue={shown.queue} queuedNeedingAnAgent={shown.queuedNeedingAnAgent} totalLabel={shown === workflow ? 'total' : `tasks in ${shown.name}`} />;
}

/** Why a workflow has no tasks of its own to count, in a line: they are other workflows', each counted once, under its own. */
export const noTasksWhy = (w: Pick<WorkflowView, 'startsOn'>): string =>
  w.startsOn.kind === 'its steps' ? "Its tasks are its steps', each counted under its own workflow."
    : w.startsOn.kind === 'a step' ? `Its tasks are ${w.startsOn.of.join(' and ')}'s, passing through it.`
      : 'It records no tasks.';

/**
 * A STEP'S CALLS IN THE WINDOW AS AN ADDITION (`stepCalls`): a step's own on its workflow's page, and on the page of a workflow
 * run as a step of another, that workflow's calls of it, its tasks passing through. The one drawing of both.
 */
export function CallsBar({ cost, hours }: { readonly cost: StepCost; readonly hours: number }) {
  return <QueueBar queue={stepCalls(cost)} queuedNeedingAnAgent={null} counts="calls" totalLabel={`calls, ${hours} h`} />;
}

/** What its Pick does with its tasks marked as needing an agent, in words. */
const needingAnAgentLine = (passedOverBecause: string | null): string =>
  passedOverBecause === null
    ? 'Each ended a run at an agent step when no agent was free for it. An agent is free now, so its Pick takes them in their queue\'s order again.'
    : `Each ended a run at an agent step when no agent was free for it. Its Pick passes over them now, because ${passedOverBecause}, and takes them in their queue's order once an agent is free.`;

/** One step's box under its heading: a step that is a workflow shows that workflow's tasks and status; any other, its own calls. */
function StepBody({ workflow, workflowOf, step, sub, subRuns, view, runsNow, hours, now, setLimit, setSetting, timing }: {
  /** The workflow whose page draws it. */
  readonly workflow: string;
  readonly workflowOf: (name: string) => WorkflowView | undefined;
  readonly step: StepSummary; readonly sub: WorkflowView | undefined; readonly subRuns: WorkflowRunsNow | undefined;
  readonly view: StepView | undefined; readonly runsNow: StepRunsNow | undefined; readonly hours: number; readonly now: number; readonly setLimit: SetLimit | undefined; readonly setSetting: SetSetting | undefined;
  /** Its time distribution (`StepTimesPart`); none until its times are read. */
  readonly timing: ReactNode;
}) {
  // What it is and what it does, in words a phone shows: its kind, then its description, never only a hover.
  const kind = <><span className="wp-kind">{kindWords(step)}</span><p className="wp-node-what">{step.description}</p></>;
  // What it inherits or sets (`settings.ts`): how long its records are kept and, where it uses an agent, the model, each with where it is set.
  const here = { workflow, step: step.name };
  const settings = (
    <div className="wp-node-settings">
      <RetentionLines level={{ kind: 'step', workflow, step: step.name }} settings={step.retention} setSetting={setSetting} />
      {step.model === null ? null : <div className={step.model.value === null ? 'wp-bad' : undefined}>{modelWords(step.model, here)}</div>}
    </div>
  );
  const cost = view?.cost ?? null;
  const at = nowWords(runsNow, now);
  // The bar: a workflow step's own tasks where its workflow records them; otherwise this workflow's calls of the step, from
  // its own step records, which a workflow run as a step on this workflow's item records too (its tasks passing through it).
  const bar = sub !== undefined && tasksShownOf(sub, workflowOf) !== null ? <Tasks workflow={sub} workflowOf={workflowOf} />
    : cost !== null ? <CallsBar cost={cost} hours={hours} />
    : <p className="wp-line wp-mut">{sub === undefined || sub.startsOn.kind === 'a step' ? `No call in the last ${hours} h.` : noTasksWhy(sub)}</p>;
  return (
    <>
      {kind}
      {settings}
      {bar}
      {sub !== undefined ? <WorkflowStatus workflow={sub} runs={subRuns} limits={sub.limits} setLimit={setLimit} /> : (
        <div className="wp-node-status">
          <span className={at === '' ? 'wp-mut' : ''}>{at === '' ? 'no run in it' : at}</span>
          {runsNow?.waitingOn === null || runsNow?.waitingOn === undefined ? null : <span>waits: {runsNow.waitingOn}</span>}
        </div>
      )}
      {cost === null ? null : <div className="wp-node-status wp-mut">{costWords(cost, step.runs === 'agentic')}</div>}
      {view === undefined || view.endings.length === 0 ? null : (
        <div className="wp-node-status wp-mut" title={view.endings.map((e) => `${e.records} ${e.outcome}: ${e.reason}`).join('\n')}>
          ended: {view.endings[0]!.reason} ({view.endings[0]!.records})
        </div>
      )}
      {timing}
    </>
  );
}

/** What one of the platform's own workflows is, in words (`system-workflows.ts`): what the app may change of it and what it may not. */
export const SYSTEM_WORKFLOW_WORDS = 'Part of the platform: the app sets its schedule, its run limit and the settings it inherits; its steps change only with the platform.';

/**
 * THE PLATFORM'S OWN WORKFLOWS, on a top-level page, apart from the app's: each by name, said in words to be the
 * platform's, with how long its steps' records are kept and where that is set, and its runs and run limit.
 */
function PlatformWorkflows({ workflows, runsOf, hrefOf, setLimit, setSetting }: { readonly workflows: ReadonlyArray<WorkflowView>; readonly runsOf: (name: string) => WorkflowRunsNow | undefined; readonly hrefOf: (path: ReadonlyArray<string>) => string; readonly setLimit: SetLimit | undefined; readonly setSetting: SetSetting | undefined }) {
  return (
    <>
      {workflows.map((w) => (
        <div key={w.name} className="wp-passing" data-system-workflow={w.name}>
          <p className="wp-line"><a href={hrefOf([w.name])}>{w.name}</a>: {w.description}</p>
          <p className="wp-line wp-mut">{SYSTEM_WORKFLOW_WORDS}</p>
          <RunsLines workflow={w} runs={runsOf(w.name)} />
          <LimitLines workflow={w} setLimit={setLimit} setSetting={setSetting} />
        </div>
      ))}
    </>
  );
}

/** One of the page's sections: a heading, and what it shows or a line saying why it shows nothing. */
function Section({ name, children }: { readonly name: string; readonly children: ReactNode }) {
  return <section className="wp-section" data-section={name}><h3 className="wp-h3">{name}</h3>{children}</section>;
}

export interface WorkflowPageProps {
  readonly data: WorkflowsPageData;
  /** The opened workflow's figures as last read, and why they could not be read, if they could not. */
  readonly figures: { readonly data: WorkflowFigures | null; readonly error: string | null };
  readonly path: ReadonlyArray<string>;
  readonly hrefOf: (path: ReadonlyArray<string>) => string;
  readonly now: number;
  readonly sourceHref?: ((source: SourceLink) => string) | undefined;
  readonly setLimit?: SetLimit | undefined;
  readonly setSetting?: SetSetting | undefined;
  /** Its steps' times as last read (`step-times.ts`), and why they could not be read; absent where the project gives none. */
  readonly times?: { readonly data: StepTimes | null; readonly error: string | null } | undefined;
}

/**
 * ONE STEP'S TIME DISTRIBUTION IN ITS BOX: over the current version of its workflow, every task's value; before the first task
 * of a new version, the previous version's, said to be that. None until the times are first read.
 */
function StepTimesPart({ step, times, now }: { readonly step: string; readonly times: StepTimes; readonly now: number }) {
  const current = times.steps.find((s) => s.step === step)?.values ?? [];
  if (current.length > 0) return <TimeDistribution values={current} />;
  if (times.previous === null) {
    return <p className="wp-line wp-mut">{times.steps.some((s) => s.values.length > 0) ? 'No task has left this step in this version yet.' : `No runs of this version yet, since ${localTime(times.since, now)}.`}</p>;
  }
  const before = times.previous.steps.find((s) => s.step === step)?.values ?? [];
  return (
    <>
      <p className="wp-line wp-mut">No runs of this version yet, since {localTime(times.since, now)}. The previous version{before.length === 0 ? ' had no task leave this step.' : ':'}</p>
      {before.length === 0 ? null : <TimeDistribution values={before} />}
    </>
  );
}

/**
 * ONE WORKFLOW'S PAGE, THE SAME FOR EVERY WORKFLOW AT EVERY DEPTH: the breadcrumb, then the workflow opened and each of its
 * sections in one order. Nothing here asks what kind of workflow it is; what differs is only what its records hold.
 */
export function WorkflowPage({ data, figures: read, path, hrefOf, now, sourceHref, setLimit, setSetting, times }: WorkflowPageProps) {
  const level: DrillLevel = drillLevel(data.view, path);
  const all = data.view.workflows;
  const workflowOf = (name: string) => all.find((w) => w.name === name);
  const runsOf = (name: string) => data.runsNow.find((r) => r.workflow === name);
  const here = level.crumbs[level.crumbs.length - 1]!.path;
  const w = level.workflow;
  const figures = read.data !== null && read.data.workflow === level.name ? read.data : null;
  // The figures of the workflow opened before this one are never shown under this one's name.
  const withFigures = (show: (f: WorkflowFigures) => ReactNode): ReactNode => (figures !== null ? show(figures)
    : <p className={read.error === null ? 'wp-line wp-mut' : 'wp-line wp-bad'}>{read.error === null ? 'Reading its figures…' : `Its figures could not be read: ${read.error}`}</p>);
  const others = [data.view.top.name, ...data.view.outermost].filter((name) => name !== level.name);
  const box = (f: WorkflowFigures) => (name: string): StepBox => {
    const step = level.steps.find((s) => s.name === name);
    const sub = step?.workflow === null || step?.workflow === undefined ? undefined : workflowOf(step.workflow);
    return {
      href: sub === undefined ? null : hrefOf([...here, name]),
      title: sub === undefined ? name : `Open ${sub.name}`,
      body: step === undefined ? null : (
        <StepBody workflow={level.name} workflowOf={workflowOf} step={step} sub={sub} subRuns={sub === undefined ? undefined : runsOf(sub.name)} view={f.steps.find((s) => s.name === name)}
          runsNow={w === null ? undefined : runsOf(w.name)?.steps.find((s) => s.step === name)} hours={f.hours} now={now} setLimit={setLimit} setSetting={setSetting}
          timing={times?.data === null || times?.data === undefined ? null : <StepTimesPart step={name} times={times.data} now={now} />} />
      ),
    };
  };
  return (
    <section className="wp-drill">
      {/* Where it is, then what it is: the path from the top-level workflow, and the workflow this page shows. */}
      <Breadcrumb crumbs={level.crumbs} hrefOf={hrefOf} />
      <WorkflowTitle name={level.name} after={w === null || sourceHref === undefined ? null : <a className="wp-mut wp-drill-source" href={sourceHref(w.source)}>source</a>} />
      {level.notFound === null ? null : <p className="wp-line wp-bad">{level.name} has no sub-workflow step named {level.notFound}.</p>}
      {/* On a top-level workflow's page, the other top-level workflows: each a top of its own, never this one. */}
      {level.crumbs.length !== 1 || others.length === 0 ? null : (
        <p className="wp-line wp-others">Other top-level workflows: {others.map((name, i) => <Fragment key={name}>{i === 0 ? '' : ', '}<a href={hrefOf(name === data.view.top.name ? [] : [name])}>{name}</a></Fragment>)}</p>
      )}
      <p className="wp-line">{level.description}</p>
      {w === null || !w.system ? null : <p className="wp-line">{SYSTEM_WORKFLOW_WORDS}</p>}
      {w === null ? null : <p className="wp-line wp-mut">{startsLine(w)}</p>}
      <Section name="Tasks">
        {w === null ? <p className="wp-line wp-mut">It is not declared, so it records nothing.</p> : (
          <>
            {/* Its own tasks; or, run as a step of another, that workflow's tasks passing through it, the bar its box shows there. */}
            {tasksShownOf(w, workflowOf) !== null ? <Tasks workflow={w} workflowOf={workflowOf} /> : withFigures((f) => f.passingThrough.length === 0 ? <Tasks workflow={w} workflowOf={workflowOf} /> : f.passingThrough.map((p) => (
              <div key={`${p.workflow}>${p.step}`} className="wp-passing">
                <p className="wp-line">{p.workflow}&apos;s tasks at its step {p.step}, last {f.hours} h:</p>
                {p.cost === null ? <p className="wp-line wp-mut">None reached it.</p> : <CallsBar cost={p.cost} hours={f.hours} />}
              </div>
            )))}
          </>
        )}
      </Section>
      <Section name="Runs">
        {w === null ? <p className="wp-line wp-mut">It is not declared, so it has no runs.</p> : <RunsLines workflow={w} runs={runsOf(w.name)} />}
      </Section>
      <Section name="Limits">
        {w === null ? <p className="wp-line wp-mut">It is not declared, so it has no limits.</p> : <LimitLines workflow={w} setLimit={setLimit} setSetting={setSetting} />}
      </Section>
      <Section name="Steps">
        {level.steps.length === 0 ? <p className="wp-line wp-mut">It declares no steps.</p> : withFigures((f) => (
          <>
            <WorkflowDag graph={f.graph} box={box(f)} />
            <p className="wp-line wp-mut">{totalLine(f, w?.usesAgents ?? false)}</p>
            {f.steps.every((s) => s.declared) ? null : (
              <p className="wp-line wp-bad">Named by its records, no longer declared: {f.steps.filter((s) => !s.declared).map((s) => `${s.name} (${s.cost?.calls ?? 0} calls)`).join('; ')}</p>
            )}
          </>
        ))}
      </Section>
      <Section name="Tasks over time">
        {/* The workflow opened and every workflow under it, at any depth. */}
        <QueueChart view={data.view} level={path.join('/')} rowWord="workflow" workflows={w === null ? [] : workflowsUnder(data.view, w.name)} />
      </Section>
      <Section name="Blocked, by reason">
        {withFigures((f) => f.blocked.length === 0 ? <p className="wp-line wp-mut">None of its tasks is blocked.</p> : (
          <table className="wp-reasons">
            <tbody>{f.blocked.map((b) => <tr key={b.why}><td className="wp-r">{b.tasks.toLocaleString('en-US')}</td><td>{b.why}</td></tr>)}</tbody>
          </table>
        ))}
      </Section>
      <Section name="Queued, needing an agent">
        {withFigures((f) => f.needingAnAgent.reasons.length === 0 ? <p className="wp-line wp-mut">None of its queued tasks needs an agent.</p> : (
          <>
            <p className={f.needingAnAgent.passedOverBecause === null ? 'wp-line' : 'wp-line wp-bad'}>{needingAnAgentLine(f.needingAnAgent.passedOverBecause)}</p>
            <table className="wp-reasons">
              <tbody>{f.needingAnAgent.reasons.map((b) => <tr key={b.why}><td className="wp-r">{b.tasks.toLocaleString('en-US')}</td><td>{b.why}</td></tr>)}</tbody>
            </table>
          </>
        ))}
      </Section>
      <Section name="What its runs gave">
        {withFigures((f) => (
          <>
            <p className="wp-line wp-mut">Its figures over the last {f.hours} h, read {whenAgo(f.at, now)}.</p>
            <p className="wp-line">{yieldLine(f, w?.finishedWord ?? null)}</p>
            <p className="wp-line">{runCostLine(f)}</p>
          </>
        ))}
      </Section>
      <Section name="Where runs stopped">{withFigures((f) => <FunnelTable funnel={f.funnel} />)}</Section>
      {/* On an app's top-level page, the platform's own workflows, apart from the app's: like the other top-level
          workflows' line, no section of the workflow's own page, so every workflow's page keeps the same sections. */}
      {level.crumbs.length !== 1 || w?.system === true || data.view.system.length === 0 ? null : (
        <div className="wp-section" data-platform-workflows="">
          <h3 className="wp-h3">Platform workflows</h3>
          <PlatformWorkflows workflows={data.view.system.flatMap((name) => all.filter((x) => x.name === name))} runsOf={runsOf} hrefOf={hrefOf} setLimit={setLimit} setSetting={setSetting} />
        </div>
      )}
    </section>
  );
}

/** How often an open workflow's figures are read again. */
const FIGURES_EVERY_MS = 15_000;

/** How often an open workflow's step times are read again: they change as tasks leave steps, a minute is soon enough. */
const TIMES_EVERY_MS = 60_000;

/** The opened workflow's figures, read from its own records while it is open, and its steps' times where the project gives them. */
function PolledWorkflowPage(props: Omit<WorkflowPageProps, 'figures' | 'times'> & { readonly figuresUrl: (workflow: string) => string; readonly timesUrl: ((workflow: string) => string) | undefined }) {
  const opened = drillLevel(props.data.view, props.path).name;
  const figures = usePolledJson<WorkflowFigures>(props.figuresUrl(opened), FIGURES_EVERY_MS);
  const times = usePolledJson<StepTimes>(props.timesUrl === undefined ? null : props.timesUrl(opened), TIMES_EVERY_MS);
  // Times of the workflow opened before this one are never shown under this one's name.
  const own = times.data !== null && times.data.workflow === opened ? times : { data: null, error: times.error };
  return <WorkflowPage {...props} figures={figures} {...(props.timesUrl === undefined ? {} : { times: own })} />;
}

export function WorkflowsDashboard({ data, error, figuresUrl, timesUrl, sourceHref, header, setLimit, setSetting, setCpuLimit, stopEverything, resume, setSpendingLimit, path, hrefOf }: WorkflowsDashboardProps) {
  const now = Date.now() / 1000;
  return (
    <div className="wp-page">
      {header}
      <p className={error === null ? 'wp-line wp-mut' : 'wp-line wp-bad'}>
        {error !== null ? `The workflows could not be read: ${error}` : data === null ? 'Reading the workflows…' : `Read from the records ${whenAgo(data.view.at, now)}.`}
      </p>
      {/* What the project gives of its machine and its agents' account: the same on every page. Nothing is drawn before the first read. */}
      {data === null ? null : (
        <>
          <p className={data.cpu.use !== null && data.cpu.use.cores > data.cpu.limit ? 'wp-line wp-bad' : 'wp-line'}>{cpuLine(data.cpu, now)}</p>
          {data.view.spending === null ? null : (
            <SpendingLimitControl spending={data.view.spending} now={now} {...(setSpendingLimit === undefined ? {} : { setSpendingLimit })} />
          )}
          <MachineControls cpu={data.cpu} stopped={data.stopped ?? null} now={now} {...(setCpuLimit === undefined ? {} : { setCpuLimit })} {...(stopEverything === undefined ? {} : { stopEverything })} {...(resume === undefined ? {} : { resume })} />
          {data.usage === undefined ? null : <AgentUsageLine usage={data.usage} now={now} />}
          {/* The app's own retention settings, above every workflow's: the same on every page. */}
          <div className="wp-app-settings" data-app-settings="">
            <p className="wp-line">The app's records, for every workflow that sets none of its own:</p>
            <RetentionLines level={{ kind: 'app' }} settings={data.view.appRetention} setSetting={setSetting} />
          </div>
          <PolledWorkflowPage data={data} path={path} hrefOf={hrefOf} now={now} figuresUrl={figuresUrl} timesUrl={timesUrl} sourceHref={sourceHref} setLimit={setLimit} setSetting={setSetting} />
        </>
      )}
    </div>
  );
}
