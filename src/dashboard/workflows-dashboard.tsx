'use client';

/**
 * THE GENERIC VIEW OF A PROJECT'S WORKFLOWS, A WORKFLOW AT A TIME (`drilldown.ts`): the page enters at the project's top
 * workflow and opens one sub-workflow step at a time, a breadcrumb saying where it is. A workflow's view shows its tasks as
 * an addition (queued + in progress + blocked + done), its runs and limits, its tasks over time, its own steps with their
 * kinds, and, read from its own records while it is open, why its blocked tasks are blocked, what its steps cost, its step
 * graph and where its runs stopped. At the top it also shows what the project gives of its machine and its agents'
 * account: the CPU limit, the stop of everything, and usage; and on every level the spending limit (`spending-limit-control.tsx`). It reads the platform's two readings
 * (`views/workflows-view.ts`) and runs now (`views/runs-now.ts`). Uses React, which the host page brings.
 */
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import type { PhaseRunsNow, StepRunsNow, WorkflowRunsNow } from '../views/runs-now';
import type { StepFunnel } from '../views/step-funnel';
import type { WorkflowGraph } from '../views/step-graph';
import type { SourceLink, StepCost, StepSummary, WorkflowFigures, WorkflowView, WorkflowsView } from '../views/workflows-view';
import { compact, duration, localTime, whenAgo } from '../views/format';
import { drillLevel } from './drilldown';
import { QueueBar } from './queue-bar';
import { QueueChart } from './queue-chart';
import { Breadcrumb, StepList } from './workflow-drilldown';
import { StepGraph } from './step-graph';
import { WorkflowDag } from './workflow-dag';
import { AgentUsageLine } from './agent-usage-line';
import type { AgentUsage } from './agent-usage';
import { MachineControls } from './machine-controls';
import { SpendingLimitControl } from './spending-limit-control';
import { heldSteps } from './spending-words';

/** What the page is given at each poll, all of it read at the request: every workflow, and where runs are now. */
export interface WorkflowsPageData {
  readonly view: WorkflowsView;
  readonly runsNow: ReadonlyArray<PhaseRunsNow>;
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

/** Which of a workflow's two limits a control sets. */
export type LimitName = 'runs' | 'agents';

/** Stores one of a workflow's limits: a whole number, or none for the run limit's default (its agents' limit). The project's own route. */
export type SetLimit = (r: { readonly workflow: string; readonly limit: LimitName; readonly value: number | null }) => Promise<void>;
/** What starts a workflow's runs, in words. */
const startsLine = (w: WorkflowView): string =>
  w.startsOn.kind === 'a step' ? `Runs as a step of ${w.startsOn.of.join(', ')}.`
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
  /** Where a definition's link goes, where the project has somewhere to show its source; with none, no link shows. */
  readonly sourceHref?: (source: SourceLink) => string;
  /** The project's own lines above everything: its title. */
  readonly header?: ReactNode;
  /** The project's name for one phase, in its own words; the phase's key where it gives none. */
  readonly phaseLabel?: (phase: string) => string;
  /** How the page sets a limit; with none the limits show without controls. */
  readonly setLimit?: SetLimit;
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

/** Polls a JSON route one request at a time, the next asked for when this one has answered. */
export const usePolledJson = <A,>(url: string, everyMs: number): { readonly data: A | null; readonly error: string | null } => {
  const [data, setData] = useState<A | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    let next: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const r = await fetch(url, { cache: 'no-store' });
        if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
        const body = (await r.json()) as A;
        if (alive) { setData(body); setError(null); }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      }
      if (alive) next = setTimeout(() => void tick(), everyMs);
    };
    void tick();
    return () => { alive = false; clearTimeout(next); };
  }, [url, everyMs]);
  return { data, error };
};

const costCells = (c: StepCost | null, agentic: boolean): ReactNode => (
  <>
    <td className="wp-r">{c === null ? '' : c.calls.toLocaleString('en-US')}</td>
    <td className={c !== null && c.failed > 0 ? 'wp-r wp-bad' : 'wp-r'}>{c === null || c.failed === 0 ? '' : c.failed.toLocaleString('en-US')}</td>
    <td className="wp-r">{c === null ? '' : duration(c.seconds)}</td>
    <td className="wp-r">{c === null || !agentic ? '' : `${compact(c.inputTokens)} / ${compact(c.outputTokens)}`}</td>
    <td className="wp-r">{c === null ? '' : duration(c.cpuSeconds)}</td>
    <td className="wp-r">{c === null || c.items === 0 ? '' : c.items.toLocaleString('en-US')}</td>
  </>
);

/** Where a step's runs are now, in words: "2 in it", "1 waiting after it since 5:04 AM · 3 min ago". */
const nowCell = (s: StepRunsNow | undefined, now: number): string => {
  if (s === undefined) return '';
  const parts = [
    ...(s.inStep > 0 ? [`${s.inStep} in it`] : []),
    ...(s.waitingAfter > 0 ? [`${s.waitingAfter} after it${s.waitingSince === null ? '' : `, since ${whenAgo(s.waitingSince, now)}`}`] : []),
  ];
  return parts.join(', ');
};

function StepsTable({ workflow, usesAgents, runs, now }: { readonly workflow: WorkflowFigures; readonly usesAgents: boolean; readonly runs: WorkflowRunsNow | undefined; readonly now: number }) {
  const runsOf = (step: string) => runs?.steps.find((s) => s.step === step);
  return (
    <div className="wp-tablewrap"><table className="wp-table">
      <thead>
        <tr>
          <th>step</th><th title="Deterministic: code only. Agentic: an agent does it. Classification: a separate classifier model decides.">how it runs</th><th>runs now</th>
          <th className="wp-r">calls</th><th className="wp-r">failed</th><th className="wp-r">time</th>
          <th className="wp-r" title="Input tokens, fresh and cached / output tokens">tokens in / out</th>
          <th className="wp-r" title="Its own and its processes' CPU">CPU</th><th className="wp-r">items</th>
          <th title="How its records ended, commonest first; the rest in the hover">ended</th>
        </tr>
      </thead>
      <tbody>
        {workflow.steps.map((s) => {
          const at = runsOf(s.name);
          return (
            <Fragment key={s.name}>
              <tr>
                <td title={s.description} className={s.declared ? '' : 'wp-bad'}>{s.name}{s.declared ? '' : ' (not declared)'}</td>
                <td>{s.runs ?? ''}</td>
                <td className="wp-mut">{nowCell(at, now)}</td>
                {costCells(s.cost, s.runs === 'agentic')}
                <td className="wp-mut" title={s.endings.map((e) => `${e.records} ${e.outcome}: ${e.reason}`).join('\n')}>{s.endings.length === 0 ? '' : `${s.endings[0]!.reason} (${s.endings[0]!.records})`}</td>
              </tr>
              {at?.waitingOn === null || at?.waitingOn === undefined ? null : (
                <tr><td /><td /><td colSpan={8} className="wp-mut">waits: {at.waitingOn}</td></tr>
              )}
            </Fragment>
          );
        })}
        <tr className="wp-total">
          <td>total</td><td /><td className="wp-mut">{runs === undefined || runs.runs === 0 ? '' : `${runs.runs} run${runs.runs === 1 ? '' : 's'}`}</td>
          {costCells(workflow.total, usesAgents)}
          <td />
        </tr>
      </tbody>
    </table></div>
  );
}

function FunnelTable({ funnel }: { readonly funnel: StepFunnel }) {
  if (funnel.runs === 0) return <p className="wp-line wp-mut">No run began since {localTime(funnel.since)}.</p>;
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

/** A figure to two places, or "none" where there was nothing to divide by. */
const per = (n: number | null): string => (n === null ? 'none' : n === 0 ? '0' : n < 0.01 ? n.toPrecision(2) : n.toFixed(n >= 10 ? 0 : 2));

/** What its runs finished over the window, per run, per million tokens and per compile, with the window before beside it. */
const yieldLine = (w: WorkflowFigures, finishedWord: string | null): string => {
  const { now, before } = w.yields;
  const word = finishedWord ?? 'finished';
  const trend = now.finished === before.finished ? 'the same as' : now.finished > before.finished ? 'up from' : 'down from';
  return `${now.finished.toLocaleString('en-US')} ${word} in ${now.runs.toLocaleString('en-US')} runs, ${trend} ${before.finished.toLocaleString('en-US')} in the ${before.runs.toLocaleString('en-US')} before: `
    + `${per(now.perRun)} a run, ${per(now.perMillionTokens)} per million tokens, ${per(now.perCompile)} a compile (before: ${per(before.perRun)}, ${per(before.perMillionTokens)}, ${per(before.perCompile)}).`;
};

/** What a run of it costs: the median run's time, tokens, CPU (its processes' part) and compiles, and its costliest run. */
const runCostLine = (w: WorkflowFigures): string => {
  const c = w.runCosts;
  if (c.median === null) return 'No run ended in the window.';
  const tokens = c.median.tokens === 0 ? '' : `, ${compact(c.median.tokens)} tokens`;
  const compiles = c.median.compiles === 0 ? '' : `, ${compact(c.median.compiles)} compiles`;
  const costliest = c.costliest === null ? '' : `; costliest ${duration(c.costliest.cpuSeconds)} of CPU, started ${localTime(c.costliest.started)}`;
  return `A run costs ${duration(c.median.seconds)}${tokens}, ${duration(c.median.cpuSeconds)} of CPU (${duration(c.median.childCpuSeconds)} in its processes)${compiles}, the median of ${c.runs.toLocaleString('en-US')} runs${costliest}.`;
};

/** What each limit sets, said on its control. */
const LIMIT_WORDS: Readonly<Record<LimitName, { readonly unit: (n: number) => string; readonly says: string }>> = {
  runs: { unit: (n) => `run${n === 1 ? '' : 's'}`, says: 'Run limit: how many runs of it may go at once, however they start; at 0 none starts. With none set: its agents\' limit where it has one, else no limit.' },
  agents: { unit: (n) => `agent${n === 1 ? '' : 's'}`, says: 'Agents\' limit: how many of its runs may be in an agent step at once. A run at an agent step with none free waits there; at 0 none goes past its first agent step.' },
};

/**
 * ONE LIMIT AND ITS BUTTONS. A click shows at once, as asked, until the page's next reading says the same; a failed one says
 * why. A run limit set can go back to its default.
 */
function LimitControl({ workflow, limit, value, isDefault, setLimit }: { readonly workflow: string; readonly limit: LimitName; readonly value: number | null; readonly isDefault: boolean; readonly setLimit: SetLimit | undefined }) {
  const [asked, setAsked] = useState<{ readonly value: number | null } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (asked !== null && (asked.value === null ? isDefault : asked.value === value && !isDefault)) setAsked(null);
  }, [asked, value, isDefault]);
  const words = LIMIT_WORDS[limit];
  const shown = asked === null || asked.value === null ? value : asked.value;
  const set = (next: number | null) => {
    if (setLimit === undefined) return;
    setAsked({ value: next });
    setFailed(null);
    setLimit({ workflow, limit, value: next }).catch((e: unknown) => { setAsked(null); setFailed(e instanceof Error ? e.message : String(e)); });
  };
  return (
    <span className="wp-limit" title={words.says} onClick={(e) => e.preventDefault()}>
      {setLimit === undefined ? null : <button type="button" aria-label={`Lower the ${limit === 'runs' ? 'run limit' : 'agents\' limit'} of ${workflow}`} disabled={shown === 0} onClick={() => set(shown === null ? 0 : shown - 1)}>−</button>}
      <span className={shown === 0 ? 'wp-bad' : 'wp-mut'}>{shown === null ? 'runs: no limit' : `${shown} ${words.unit(shown)}`}{limit === 'runs' && isDefault && shown !== null && asked === null ? ' (default)' : ''}</span>
      {setLimit === undefined ? null : <button type="button" aria-label={`Raise the ${limit === 'runs' ? 'run limit' : 'agents\' limit'} of ${workflow}`} onClick={() => set(shown === null ? 1 : shown + 1)}>+</button>}
      {setLimit === undefined || limit !== 'runs' || isDefault ? null : <button type="button" aria-label={`Put the run limit of ${workflow} back to its default`} onClick={() => set(null)}>default</button>}
      {failed === null ? null : <span className="wp-bad">not saved: {failed}</span>}
    </span>
  );
}

/** A workflow's runs and agents now, and its limits with their controls: what its node shows below its queue. */
function WorkflowStatus({ workflow, runs, limits, setLimit }: { readonly workflow: WorkflowView; readonly runs: WorkflowRunsNow | undefined; readonly limits: WorkflowLimits | null; readonly setLimit: SetLimit | undefined }) {
  const going = runs?.runs ?? 0;
  return (
    <>
      <span className={going === 0 ? 'wp-mut' : ''}>{going === 0 ? 'no run going' : `${going} run${going === 1 ? '' : 's'} going`}</span>
      {workflow.usesAgents ? <span className="wp-count" title="Its runs in an agent step now">{runs?.onAgents ?? 0} on agents</span> : null}
      {limits === null ? null : (
        <>
          <LimitControl workflow={workflow.name} limit="runs" value={limits.runs} isDefault={!limits.runsSet} setLimit={setLimit} />
          {limits.agents === null ? null : <LimitControl workflow={workflow.name} limit="agents" value={limits.agents} isDefault={false} setLimit={setLimit} />}
        </>
      )}
    </>
  );
}

/** What its Pick does with its tasks marked as needing an agent, in words. */
const needingAnAgentLine = (passedOverBecause: string | null): string =>
  passedOverBecause === null
    ? 'Each ended a run at an agent step when no agent could be had. An agent can be had now, so its Pick takes them in their queue\'s order again.'
    : `Each ended a run at an agent step when no agent could be had. Its Pick passes over them now, because ${passedOverBecause}, and takes them in their queue's order once an agent can be had.`;

/** How often an open workflow's figures are read again. */
const FIGURES_EVERY_MS = 15_000;

/**
 * An open workflow: what it gave and cost, its steps, its step graph and where its runs stopped, read from its own records
 * while it is open. The figures of the workflow opened before it are never shown under this one's name.
 */
function WorkflowDetail({ workflow, runs, now, figuresUrl, hrefOfWorkflow }: { readonly workflow: WorkflowView; readonly runs: WorkflowRunsNow | undefined; readonly now: number; readonly figuresUrl: (workflow: string) => string; readonly hrefOfWorkflow: (workflow: string) => string }) {
  const read = usePolledJson<WorkflowFigures>(figuresUrl(workflow.name), FIGURES_EVERY_MS);
  const figures = read.data !== null && read.data.workflow === workflow.name ? read.data : null;
  return (
    <>
      <h3 className="wp-h3">{workflow.name}: its steps</h3>
      {figures === null ? <p className={read.error === null ? 'wp-line wp-mut' : 'wp-line wp-bad'}>{read.error === null ? 'Reading its figures…' : `Its figures could not be read: ${read.error}`}</p> : (
        <>
          <p className="wp-line wp-mut">Its figures over the last {figures.hours} h, read {whenAgo(figures.at, now)}.</p>
          {figures.blocked.length === 0 ? null : (
            <>
              <h4 className="wp-h4">Blocked, by reason</h4>
              <table className="wp-reasons">
                <tbody>
                  {figures.blocked.map((b) => <tr key={b.why}><td className="wp-r">{b.tasks.toLocaleString("en-US")}</td><td>{b.why}</td></tr>)}
                </tbody>
              </table>
            </>
          )}
          {figures.needingAnAgent.reasons.length === 0 ? null : (
            <>
              <h4 className="wp-h4">Queued, needing an agent</h4>
              <p className={figures.needingAnAgent.passedOverBecause === null ? 'wp-line' : 'wp-line wp-bad'}>{needingAnAgentLine(figures.needingAnAgent.passedOverBecause)}</p>
              <table className="wp-reasons">
                <tbody>
                  {figures.needingAnAgent.reasons.map((b) => <tr key={b.why}><td className="wp-r">{b.tasks.toLocaleString("en-US")}</td><td>{b.why}</td></tr>)}
                </tbody>
              </table>
            </>
          )}
          {workflow.item === null ? null : <p className="wp-line">{yieldLine(figures, workflow.finishedWord)}</p>}
          <p className="wp-line">{runCostLine(figures)}</p>
          <StepsTable workflow={figures} usesAgents={workflow.usesAgents} runs={runs} now={now} />
          <h4 className="wp-h4">Step graph</h4>
          <div className="wp-tablewrap"><StepGraph graph={figures.graph} hrefOfWorkflow={hrefOfWorkflow} /></div>
          <h4 className="wp-h4">Where runs stopped</h4>
          <FunnelTable funnel={figures.funnel} />
        </>
      )}
    </>
  );
}

/**
 * ONE LEVEL OF THE DRILL-DOWN: the breadcrumb, then the workflow opened: what it is, its tasks as an addition, its runs and
 * limits, and its own steps, each with its kind, a sub-workflow step a link one level down. Below the top, its figures too.
 */
function DrillLevelView({ data, path, hrefOf, now, figuresUrl, sourceHref, phaseLabel, setLimit }: {
  readonly data: WorkflowsPageData; readonly path: ReadonlyArray<string>; readonly hrefOf: (path: ReadonlyArray<string>) => string; readonly now: number;
  readonly figuresUrl: (workflow: string) => string; readonly sourceHref: ((source: SourceLink) => string) | undefined; readonly phaseLabel: (phase: string) => string; readonly setLimit: SetLimit | undefined;
}) {
  const level = drillLevel(data.view, path);
  const all = data.view.groups.flatMap((g) => g.workflows);
  const workflowOf = (name: string) => all.find((w) => w.name === name);
  const runsOf = (name: string) => data.runsNow.flatMap((p) => p.workflows).find((r) => r.workflow === name);
  const w = level.workflow;
  const runs = w === null ? undefined : runsOf(w.name);
  // At the top, each step is a workflow of one of the project's stages, which heads its steps.
  const stageOf = (workflow: string | null) => (workflow === null ? null : workflowOf(workflow)?.phase ?? null);
  return (
    <section className="wp-drill">
      {/* The breadcrumb is the title: its last part names the workflow opened. */}
      <Breadcrumb crumbs={level.crumbs} hrefOf={hrefOf} after={w === null || sourceHref === undefined ? null : <a className="wp-mut wp-drill-source" href={sourceHref(w.source)}>source</a>} />
      {level.notFound === null ? null : <p className="wp-line wp-bad">{level.name} has no sub-workflow step named {level.notFound}.</p>}
      <p className="wp-line">{level.description}</p>
      {w === null ? null : <p className="wp-line wp-mut">{startsLine(w)}</p>}
      {w === null || w.queue === null ? null : <QueueBar queue={w.queue} queuedNeedingAnAgent={w.queuedNeedingAnAgent} />}
      {w === null ? null : <div className="wp-node-status wp-drill-status"><WorkflowStatus workflow={w} runs={runs} limits={w.limits} setLimit={setLimit} /></div>}
      {/* Its tasks over time: at the top a row for each step that has tasks; below it, the workflow opened and each such step of its own. */}
      <QueueChart view={data.view} level={path.join("/")} rowWord={w === null ? "step" : "workflow"}
        workflows={[...(w === null ? [] : [w]), ...level.steps.flatMap((s) => { const sub = s.workflow === null ? undefined : workflowOf(s.workflow); return sub === undefined || sub.name === w?.name ? [] : [sub]; })]} />
      {/* At the top, the map of its steps: each workflow a box whose name opens it, with the arrows work takes between them. */}
      {w !== null ? null : (
        <>
          <h3 className="wp-h3">Map</h3>
          <WorkflowDag view={data.view} phaseLabel={phaseLabel} hrefOfWorkflow={(name) => hrefOf([name])}
            nodeStatus={(node) => <WorkflowStatus workflow={node} runs={runsOf(node.name)} limits={node.limits} setLimit={setLimit} />} />
        </>
      )}
      <h3 className="wp-h3">Steps</h3>
      <StepList
        steps={level.steps} path={level.crumbs[level.crumbs.length - 1]!.path} hrefOf={hrefOf} workflowOf={workflowOf} runsOf={runsOf} runs={runs}
        {...(w === null ? { groupKey: (s: StepSummary) => stageOf(s.workflow), groupOf: (s: StepSummary) => { const stage = stageOf(s.workflow); return stage === null ? null : phaseLabel(stage); } } : {})}
      />
      {w === null ? null : <WorkflowDetail workflow={w} runs={runs} now={now} figuresUrl={figuresUrl} hrefOfWorkflow={(name) => hrefOf([...level.crumbs[level.crumbs.length - 1]!.path, name])} />}
    </section>
  );
}

export function WorkflowsDashboard({ data, error, figuresUrl, sourceHref, header, phaseLabel, setLimit, setCpuLimit, stopEverything, resume, setSpendingLimit, path, hrefOf }: WorkflowsDashboardProps) {
  const now = Date.now() / 1000;
  const atTheTop = path.length === 0;
  return (
    <div className="wp-page">
      {header}
      <p className={error === null ? 'wp-line wp-mut' : 'wp-line wp-bad'}>
        {error !== null ? `The workflows could not be read: ${error}` : data === null ? 'Reading the workflows…' : `Read from the records ${whenAgo(data.view.at, now)}.`}
      </p>
      {data === null ? null : <p className={data.cpu.use !== null && data.cpu.use.cores > data.cpu.limit ? 'wp-line wp-bad' : 'wp-line'}>{cpuLine(data.cpu, now)}</p>}
      {/* The spending limit holds agent steps at every level, so every level says where it stands. */}
      {data === null || data.view.spending === null ? null : (
        <SpendingLimitControl spending={data.view.spending} held={heldSteps(data.runsNow)} now={now} {...(setSpendingLimit === undefined ? {} : { setSpendingLimit })} />
      )}
      {/* Nothing a level decides is drawn before the first read: a server draws one page for every level's address. */}
      {data === null || !atTheTop ? null : (
        <>
          <MachineControls cpu={data.cpu} stopped={data.stopped ?? null} now={now} {...(setCpuLimit === undefined ? {} : { setCpuLimit })} {...(stopEverything === undefined ? {} : { stopEverything })} {...(resume === undefined ? {} : { resume })} />
          {data.usage === undefined ? null : <AgentUsageLine usage={data.usage} now={now} />}
        </>
      )}
      {data === null ? null : (
        <DrillLevelView data={data} path={path} hrefOf={hrefOf} now={now} figuresUrl={figuresUrl} sourceHref={sourceHref} phaseLabel={(phase) => (phaseLabel === undefined ? phase : phaseLabel(phase))} setLimit={setLimit} />
      )}
    </div>
  );
}
