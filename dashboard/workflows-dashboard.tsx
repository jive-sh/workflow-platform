'use client';

/**
 * THE GENERIC VIEW OF A PROJECT'S WORKFLOWS: by phase, each workflow a row that opens to its steps (what each cost and where
 * its runs are now, what a waiting one waits on), its step graph with the window's runs on each edge, and where its runs
 * stopped and why. It reads only the platform's view (`views/workflows-view.ts`) and runs now (`views/runs-now.ts`); a
 * project plugs its own panels in around it (`header`, `panels`, `phaseSummary`). Uses React and nothing else, which the
 * host page brings.
 */
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { RUN_ENDS, RUN_STARTS } from '../src/graph';
import type { PhaseRunsNow, StepRunsNow, WorkflowRunsNow } from '../src/views/runs-now';
import type { StepFunnel } from '../src/views/step-funnel';
import type { WorkflowGraph } from '../src/views/step-graph';
import type { SourceLink, StepCost, WorkflowView, WorkflowsView } from '../src/views/workflows-view';
import { compact, duration, localTime, whenAgo } from '../src/views/format';

/** What the page is given: the stored view, and where runs are now. */
export interface WorkflowsPageData {
  readonly view: WorkflowsView;
  readonly runsNow: ReadonlyArray<PhaseRunsNow>;
  /** The one CPU limit and the newest reading of what the project used (`CpuLimit`). */
  readonly cpu: { readonly limit: number; readonly use: { readonly at: number; readonly cores: number; readonly held: number; readonly waiting: number } | null };
  /** Every limited workflow's two limits now, read at the request (`platform.limitsNow`): what the limit controls show. */
  readonly limitsNow: Readonly<Record<string, WorkflowLimits>>;
}

type WorkflowLimits = NonNullable<WorkflowView['limits']>;

/** Which of a workflow's two limits a control sets. */
export type LimitName = 'runs' | 'agents';

/** Stores one of a workflow's limits: a whole number, or none for the run limit's default (its agents' limit). The project's own route. */
export type SetLimit = (r: { readonly workflow: string; readonly limit: LimitName; readonly value: number | null }) => Promise<void>;

/** Where the project stands against its one CPU limit, in words. */
const cpuLine = (cpu: WorkflowsPageData['cpu'], now: number): string =>
  cpu.use === null
    ? `CPU limit: ${cpu.limit} cores; no reading of what the project uses yet.`
    : `CPU: the project used ${cpu.use.cores.toFixed(1)} of its ${cpu.limit}-core limit at ${whenAgo(cpu.use.at, now)}; ${cpu.use.held} slot${cpu.use.held === 1 ? '' : 's'} held, ${cpu.use.waiting} waiting.`;

export interface WorkflowsDashboardProps {
  readonly data: WorkflowsPageData | null;
  /** Why the data could not be read, if it could not; the last data read stays shown. */
  readonly error: string | null;
  /** Where a definition's link goes: the project's source viewer. */
  readonly sourceHref: (source: SourceLink) => string;
  /** The project's own lines above everything: its title, its status. */
  readonly header?: ReactNode;
  /** The project's own panels, between the header and the workflows. */
  readonly panels?: ReactNode;
  /** The project's name for one phase, in its own words; the phase's key where it gives none. */
  readonly phaseLabel?: (phase: string) => string;
  /** The project's figures for one phase, on its heading line. */
  readonly phaseSummary?: (phase: string) => ReactNode;
  /** How the page sets a limit; with none the limits show without controls. */
  readonly setLimit?: SetLimit;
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

const costCells = (c: StepCost | null, agent: boolean): ReactNode => (
  <>
    <td className="wp-r">{c === null ? '' : c.calls.toLocaleString('en-US')}</td>
    <td className={c !== null && c.failed > 0 ? 'wp-r wp-bad' : 'wp-r'}>{c === null || c.failed === 0 ? '' : c.failed.toLocaleString('en-US')}</td>
    <td className="wp-r">{c === null ? '' : duration(c.seconds)}</td>
    <td className="wp-r">{c === null || !agent ? '' : `${compact(c.inputTokens)} / ${compact(c.outputTokens)}`}</td>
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

function StepsTable({ workflow, runs, now }: { readonly workflow: WorkflowView; readonly runs: WorkflowRunsNow | undefined; readonly now: number }) {
  const runsOf = (step: string) => runs?.steps.find((s) => s.step === step);
  return (
    <div className="wp-tablewrap"><table className="wp-table">
      <thead>
        <tr>
          <th>step</th><th title="Uses an agent">agent</th><th>runs now</th>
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
                <td>{s.agent ? '✓' : ''}</td>
                <td className="wp-mut">{nowCell(at, now)}</td>
                {costCells(s.cost, s.agent)}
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
          {costCells(workflow.total, workflow.usesAgents)}
          <td />
        </tr>
      </tbody>
    </table></div>
  );
}

function GraphTable({ graph }: { readonly graph: WorkflowGraph }) {
  if (!graph.declared) return <p className="wp-line wp-bad">No step graph declared yet.</p>;
  const end = (name: string) => (name === RUN_STARTS || name === RUN_ENDS ? <span className="wp-mut">{name}</span> : name);
  return (
    <div className="wp-tablewrap"><table className="wp-table">
      <thead><tr><th>from</th><th>to</th><th>when</th><th className="wp-r">runs</th></tr></thead>
      <tbody>
        {graph.edges.map((e) => (
          <tr key={`${e.from}\u0000${e.to}`}>
            <td>{end(e.from)}</td><td>{end(e.to)}</td><td className="wp-mut">{e.when}</td>
            <td className="wp-r">{e.runs === 0 ? '' : e.runs.toLocaleString('en-US')}</td>
          </tr>
        ))}
        {graph.undeclared.map((e) => (
          <tr key={`undeclared\u0000${e.from}\u0000${e.to}`} className="wp-bad">
            <td>{end(e.from)}</td><td>{end(e.to)}</td><td>not declared</td><td className="wp-r">{e.runs.toLocaleString('en-US')}</td>
          </tr>
        ))}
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
const yieldLine = (w: WorkflowView): string => {
  const { now, before } = w.yields;
  const word = w.finishedWord ?? 'finished';
  const trend = now.finished === before.finished ? 'the same as' : now.finished > before.finished ? 'up from' : 'down from';
  return `${now.finished.toLocaleString('en-US')} ${word} in ${now.runs.toLocaleString('en-US')} runs, ${trend} ${before.finished.toLocaleString('en-US')} in the ${before.runs.toLocaleString('en-US')} before: `
    + `${per(now.perRun)} a run, ${per(now.perMillionTokens)} per million tokens, ${per(now.perCompile)} a compile (before: ${per(before.perRun)}, ${per(before.perMillionTokens)}, ${per(before.perCompile)}).`;
};

/** What a run of it costs: the median run's time, tokens, CPU (its processes' part) and compiles, and its costliest run. */
const runCostLine = (w: WorkflowView): string => {
  const c = w.runCosts;
  if (c.median === null) return 'No run ended in the window.';
  const tokens = c.median.tokens === 0 ? '' : `, ${compact(c.median.tokens)} tokens`;
  const compiles = c.median.compiles === 0 ? '' : `, ${compact(c.median.compiles)} compiles`;
  const costliest = c.costliest === null ? '' : `; costliest ${duration(c.costliest.cpuSeconds)} of CPU, started ${localTime(c.costliest.started)}`;
  return `A run costs ${duration(c.median.seconds)}${tokens}, ${duration(c.median.cpuSeconds)} of CPU (${duration(c.median.childCpuSeconds)} in its processes)${compiles}, the median of ${c.runs.toLocaleString('en-US')} runs${costliest}.`;
};

const queueLine = (w: WorkflowView): string => {
  if (w.queue === null) return '';
  return Object.entries(w.queue).filter(([, n]) => n > 0).map(([bucket, n]) => `${n.toLocaleString('en-US')} ${bucket}`).join(' · ');
};

/** What each limit sets, said on its control. */
const LIMIT_WORDS: Readonly<Record<LimitName, { readonly unit: (n: number) => string; readonly says: string }>> = {
  runs: { unit: (n) => `run${n === 1 ? '' : 's'}`, says: 'Run limit: how many runs of it are kept going at once. With none set it is its agents\' limit.' },
  agents: { unit: (n) => `agent${n === 1 ? '' : 's'}`, says: 'Agents\' limit: how many of its runs may be in an agent step at once. A run at an agent step with none free waits there; at 0 none goes past its first agent step.' },
};

/**
 * ONE LIMIT AND ITS BUTTONS. A click shows at once, as asked, until the page's next reading says the same; a failed one says
 * why. A run limit set can go back to its default.
 */
function LimitControl({ workflow, limit, value, isDefault, setLimit }: { readonly workflow: string; readonly limit: LimitName; readonly value: number; readonly isDefault: boolean; readonly setLimit: SetLimit | undefined }) {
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
      {setLimit === undefined ? null : <button type="button" aria-label={`Lower the ${limit === 'runs' ? 'run limit' : 'agents\' limit'} of ${workflow}`} disabled={shown === 0} onClick={() => set(shown - 1)}>−</button>}
      <span className="wp-mut">{shown} {words.unit(shown)}{limit === 'runs' && isDefault && asked === null ? ' (default)' : ''}</span>
      {setLimit === undefined ? null : <button type="button" aria-label={`Raise the ${limit === 'runs' ? 'run limit' : 'agents\' limit'} of ${workflow}`} onClick={() => set(shown + 1)}>+</button>}
      {setLimit === undefined || limit !== 'runs' || isDefault ? null : <button type="button" aria-label={`Put the run limit of ${workflow} back to its default`} onClick={() => set(null)}>default</button>}
      {failed === null ? null : <span className="wp-bad">not saved: {failed}</span>}
    </span>
  );
}

function WorkflowRow({ workflow, runs, now, sourceHref, limits, setLimit }: { readonly workflow: WorkflowView; readonly runs: WorkflowRunsNow | undefined; readonly now: number; readonly sourceHref: (s: SourceLink) => string; readonly limits: WorkflowLimits | null; readonly setLimit: SetLimit | undefined }) {
  const going = runs?.runs ?? 0;
  return (
    <details className="wp-workflow">
      <summary>
        <a href={sourceHref(workflow.source)} title={workflow.description} onClick={(e) => e.stopPropagation()}>{workflow.name}</a>
        {workflow.usesAgents ? <span className="wp-count" title="Runs on an agent now">{runs?.onAgents ?? 0} on agents</span> : null}
        <span className="wp-mut">{going === 0 ? 'no run going' : `${going} run${going === 1 ? '' : 's'} going`}</span>
        {limits === null ? null : (
          <>
            <LimitControl workflow={workflow.name} limit="runs" value={limits.runs} isDefault={!limits.runsSet} setLimit={setLimit} />
            <LimitControl workflow={workflow.name} limit="agents" value={limits.agents} isDefault={false} setLimit={setLimit} />
          </>
        )}
        {workflow.paused === null ? null : <span className="wp-bad" title={workflow.paused}>paused</span>}
        {workflow.queue === null ? null : <span className="wp-mut" title={`Its ${workflow.item ?? 'item'}s by bucket`}>{queueLine(workflow)}</span>}
      </summary>
      {workflow.item === null ? null : <p className="wp-line">{yieldLine(workflow)}</p>}
      <p className="wp-line">{runCostLine(workflow)}</p>
      <StepsTable workflow={workflow} runs={runs} now={now} />
      <h4 className="wp-h4">Step graph</h4>
      <GraphTable graph={workflow.graph} />
      <h4 className="wp-h4">Where runs stopped</h4>
      <FunnelTable funnel={workflow.funnel} />
    </details>
  );
}

export function WorkflowsDashboard({ data, error, sourceHref, header, panels, phaseLabel, phaseSummary, setLimit }: WorkflowsDashboardProps) {
  const now = Date.now() / 1000;
  return (
    <div className="wp-page">
      {header}
      <p className={error === null ? 'wp-line wp-mut' : 'wp-line wp-bad'}>
        {error !== null ? `The workflows could not be read: ${error}` : data === null ? 'Reading the workflows…' : `Figures over the last ${data.view.hours} h, built ${whenAgo(data.view.at, now)}.`}
      </p>
      {data === null ? null : <p className={data.cpu.use !== null && data.cpu.use.cores > data.cpu.limit ? 'wp-line wp-bad' : 'wp-line'}>{cpuLine(data.cpu, now)}</p>}
      {panels}
      {data === null ? null : data.view.groups.map((g) => {
        const phaseRuns = data.runsNow.find((p) => p.phase === g.phase);
        return (
          <section key={g.phase} className="wp-phase">
            <h2 className="wp-h2">
              {phaseLabel === undefined ? g.phase : phaseLabel(g.phase)}
              <span className="wp-mut"> · {phaseRuns === undefined ? 0 : phaseRuns.runs} running, {phaseRuns === undefined ? 0 : phaseRuns.onAgents} on agents</span>
              {phaseSummary === undefined ? null : <span className="wp-mut"> · {phaseSummary(g.phase)}</span>}
            </h2>
            {g.workflows.map((w) => (
              <WorkflowRow key={w.name} workflow={w} runs={phaseRuns?.workflows.find((r) => r.workflow === w.name)} now={now} sourceHref={sourceHref} limits={data.limitsNow[w.name] ?? w.limits} setLimit={setLimit} />
            ))}
          </section>
        );
      })}
    </div>
  );
}
