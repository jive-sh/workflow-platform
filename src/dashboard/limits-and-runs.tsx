'use client';

/**
 * A WORKFLOW'S RUNS AND ITS LIMITS, each on lines of its own. Alex, 2026-11-22: "i really want to see all this on separate
 * lines. the set limits controls and the current runs status".
 *
 *   Runs    each state its runs are in, a count and its words, added up to the runs going, laid out as a workflow's tasks are.
 *   Limits  each limit on a line with its control and where its value is set: its run limit, its agents' limit, how long its
 *           records are kept and the fewest of its runs kept however old (`settings.ts`), the last two set while the app runs.
 *
 * The same control sets every number (`NumberControl`): a click shows at once, as asked, until the page's next reading says
 * the same; a failed one says why; a value set can go back to its default.
 */
import { useEffect, useState, type ReactNode } from 'react';
import type { RuntimeSettingName, SettingLevel } from '../settings';
import type { WorkflowRunsNow } from '../views/runs-now';
import type { RetentionSettings, WorkflowView } from '../views/workflows-view';
import { runsDoingLines } from './run-doing-words';
import { setOnWords } from './setting-words';

/** Which of a workflow's two limits a control sets. */
export type LimitName = 'runs' | 'agents';

/** Stores one of a workflow's limits: a whole number, or none for the run limit's default (its agents' limit). The project's own route. */
export type SetLimit = (r: { readonly workflow: string; readonly limit: LimitName; readonly value: number | null }) => Promise<void>;

/** Stores a retention setting at one level: a value, or none to put that level back to its code's value. The project's own route. */
export type SetSetting = (r: { readonly level: SettingLevel; readonly name: RuntimeSettingName; readonly value: number | null }) => Promise<void>;

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** ONE NUMBER AND ITS BUTTONS: − and + by `step`, never below `min`, and back to its default where it is set. */
export function NumberControl({ name, value, words, step, min, isSet, resettable, says, set }: {
  /** What it sets, for its buttons' labels: "the run limit of Decompile". */
  readonly name: string;
  /** Its value now; none for no limit. */
  readonly value: number | null;
  readonly words: (value: number | null) => string;
  readonly step: number;
  readonly min: number;
  /** Whether a value is set at its level, not its default. */
  readonly isSet: boolean;
  /** Whether it has a default a set value can go back to. */
  readonly resettable: boolean;
  readonly says: string;
  /** Stores a value, or none for the default; with none, the number shows without buttons. */
  readonly set: ((value: number | null) => Promise<void>) | undefined;
}) {
  const [asked, setAsked] = useState<{ readonly value: number | null } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (asked !== null && (asked.value === null ? !isSet : asked.value === value && isSet)) setAsked(null);
  }, [asked, value, isSet]);
  const shown = asked === null || asked.value === null ? value : asked.value;
  const ask = (next: number | null) => {
    if (set === undefined) return;
    setAsked({ value: next });
    setFailed(null);
    set(next).catch((e: unknown) => { setAsked(null); setFailed(e instanceof Error ? e.message : String(e)); });
  };
  return (
    <span className="wp-limit" title={says} onClick={(e) => e.preventDefault()}>
      {set === undefined ? null : <button type="button" aria-label={`Lower ${name}`} disabled={shown !== null && shown - step < min} onClick={() => ask(shown === null ? min : shown - step)}>−</button>}
      <span className={shown === 0 ? 'wp-bad' : undefined}>{words(shown)}</span>
      {set === undefined ? null : <button type="button" aria-label={`Raise ${name}`} onClick={() => ask(shown === null ? Math.max(min, step) : shown + step)}>+</button>}
      {set === undefined || !resettable || !isSet ? null : <button type="button" aria-label={`Put ${name} back to its default`} onClick={() => ask(null)}>default</button>}
      {failed === null ? null : <span className="wp-bad">not saved: {failed}</span>}
    </span>
  );
}

/** What each limit sets, said on its control. */
const LIMIT_WORDS: Readonly<Record<LimitName, { readonly unit: (n: number) => string; readonly says: string }>> = {
  runs: { unit: (n) => plural(n, 'run', 'runs'), says: 'Run limit: how many runs of it may go at once, however they start; at 0 none starts. With none set: its agents\' limit where it has one, else no limit.' },
  agents: { unit: (n) => plural(n, 'agent', 'agents'), says: 'Agents\' limit: how many agents the runs under it may hold at once. A run claims one at its first agent step and holds it to its end; with none free it gives its task back, marked as needing an agent, and ends. At 0 no run gets one.' },
};

/** One of a workflow's two limits and its buttons. */
export function LimitControl({ workflow, limit, value, isSet, setLimit }: { readonly workflow: string; readonly limit: LimitName; readonly value: number | null; readonly isSet: boolean; readonly setLimit: SetLimit | undefined }) {
  const words = LIMIT_WORDS[limit];
  return (
    <NumberControl name={`the ${limit === 'runs' ? 'run limit' : 'agents\' limit'} of ${workflow}`} value={value} words={(n) => (n === null ? 'no limit' : words.unit(n))}
      step={1} min={0} isSet={isSet} resettable={limit === 'runs'} says={words.says}
      set={setLimit === undefined ? undefined : (next) => setLimit({ workflow, limit, value: next })} />
  );
}

/** What each retention setting is, as its control says it: its words, how far a click moves it, and its least value. */
const SETTING_WORDS: Readonly<Record<RuntimeSettingName, { readonly label: string; readonly words: (n: number) => string; readonly step: number; readonly min: number; readonly says: string }>> = {
  retentionDays: { label: 'keeps', words: (n) => plural(n, 'day', 'days'), step: 1, min: 1, says: 'How many days the records of its runs are kept once each run has ended; older ones are deleted by the platform\'s own workflow Retention, but for its newest runs.' },
  keepAtLeastRuns: { label: 'keeps at least', words: (n) => plural(n, 'run', 'runs'), step: 1_000, min: 0, says: 'How many of each step\'s newest runs keep their records however long ago they ended, so a finished or stalled project keeps its last runs.' },
};

/** A level as its control's name says it. Pure. */
const levelWords = (level: SettingLevel): string => (level.kind === 'app' ? 'the app' : level.kind === 'workflow' ? level.workflow : `step ${level.step} of ${level.workflow}`);

/** One retention setting at one level, its buttons, and where its value is set. */
export function SettingControl({ level, name, settings, setSetting }: { readonly level: SettingLevel; readonly name: RuntimeSettingName; readonly settings: RetentionSettings; readonly setSetting: SetSetting | undefined }) {
  const words = SETTING_WORDS[name];
  const kept = name === 'retentionDays' ? settings.days : settings.atLeastRuns;
  const isSet = name === 'retentionDays' ? settings.storedHere.days : settings.storedHere.atLeastRuns;
  const here = level.kind === 'app' ? { workflow: '', step: null } : level.kind === 'workflow' ? { workflow: level.workflow, step: null } : { workflow: level.workflow, step: level.step };
  return (
    <>
      <NumberControl name={`how many ${name === 'retentionDays' ? 'days' : 'runs at least'} ${levelWords(level)} keeps`} value={kept.value} words={(n) => words.words(n ?? 0)}
        step={words.step} min={words.min} isSet={isSet} resettable says={words.says} set={setSetting === undefined ? undefined : (next) => setSetting({ level, name, value: next })} />
      <span className="wp-mut">({setOnWords(kept.setOn, here)})</span>
    </>
  );
}

/** One line of a limits table: what it limits, its control, and anything after. */
function LimitLine({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return <tr><td className="wp-limits-label">{label}</td><td>{children}</td></tr>;
}

/** Where a workflow's own limit is set, in words. Pure. */
const limitSetOn = (set: boolean, otherwise: string): string => (set ? 'set on this workflow' : otherwise);

/**
 * A WORKFLOW'S LIMITS, A LINE EACH: its run limit and agents' limit where it has them, and its own retention settings,
 * which every step under it that sets none inherits. Each line says where its value is set.
 */
export function LimitLines({ workflow, setLimit, setSetting }: { readonly workflow: WorkflowView; readonly setLimit: SetLimit | undefined; readonly setSetting: SetSetting | undefined }) {
  const limits = workflow.limits;
  const level: SettingLevel = { kind: 'workflow', workflow: workflow.name };
  return (
    <table className="wp-limits">
      <tbody>
        {limits === null ? (
          <LimitLine label="runs">
            <span className="wp-mut">{workflow.startsOn.kind === 'a step' ? `none of its own: its runs are steps of ${workflow.startsOn.of.join(', ')}` : 'none of its own: each of its steps is a workflow with its own'}</span>
          </LimitLine>
        ) : (
          <>
            <LimitLine label="runs">
              <LimitControl workflow={workflow.name} limit="runs" value={limits.runs} isSet={limits.runsSet} setLimit={setLimit} />
              <span className="wp-mut">({limitSetOn(limits.runsSet, limits.agents === null ? 'the default: no limit' : 'the default: its agents\' limit')})</span>
            </LimitLine>
            {limits.agents === null ? null : (
              <LimitLine label="agents">
                <LimitControl workflow={workflow.name} limit="agents" value={limits.agents} isSet setLimit={setLimit} />
                <span className="wp-mut">({limitSetOn(limits.agentsSet, 'the default')})</span>
              </LimitLine>
            )}
          </>
        )}
        <LimitLine label={SETTING_WORDS.retentionDays.label}><SettingControl level={level} name="retentionDays" settings={workflow.retention} setSetting={setSetting} /></LimitLine>
        <LimitLine label={SETTING_WORDS.keepAtLeastRuns.label}><SettingControl level={level} name="keepAtLeastRuns" settings={workflow.retention} setSetting={setSetting} /></LimitLine>
      </tbody>
    </table>
  );
}

/** Retention settings at one level other than a workflow's own (the app, or a step in its box), a line each. */
export function RetentionLines({ level, settings, setSetting }: { readonly level: SettingLevel; readonly settings: RetentionSettings; readonly setSetting: SetSetting | undefined }) {
  return (
    <table className="wp-limits">
      <tbody>
        <LimitLine label={SETTING_WORDS.retentionDays.label}><SettingControl level={level} name="retentionDays" settings={settings} setSetting={setSetting} /></LimitLine>
        <LimitLine label={SETTING_WORDS.keepAtLeastRuns.label}><SettingControl level={level} name="keepAtLeastRuns" settings={settings} setSetting={setSetting} /></LimitLine>
      </tbody>
    </table>
  );
}

/** A WORKFLOW'S GOING RUNS, A LINE A STATE, added up to the runs going, as its tasks are (`runsDoingLines`). */
export function RunsLines({ workflow, runs }: { readonly workflow: WorkflowView; readonly runs: WorkflowRunsNow | undefined }) {
  const lines = runsDoingLines({ doing: runs?.doing ?? [], usesAgents: workflow.usesAgents });
  const going = runs?.runs ?? 0;
  return (
    <table className="wp-sum" data-counts="runs" title="Each run going counted once, by its newest step record, read through a sub-workflow step to the run it started">
      <tbody>
        {lines.map((l, i) => (
          <tr key={l.words}>
            <td className="wp-sum-plus">{i === lines.length - 1 && lines.length > 1 ? '+' : ''}</td>
            <td className="wp-sum-n">{l.runs.toLocaleString('en-US')}</td>
            <td className="wp-sum-label">{l.words}</td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr className="wp-sum-total">
          <td className="wp-sum-plus" />
          <td className="wp-sum-n">{going.toLocaleString('en-US')}</td>
          <td className="wp-sum-label">going</td>
        </tr>
      </tfoot>
    </table>
  );
}
