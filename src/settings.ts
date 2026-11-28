/**
 * THE SETTINGS A WORKFLOW TREE INHERITS: how long its records are kept, the fewest of its runs kept however old, and the
 * model its agent steps run on. Alex, 2026-11-21: "time based retention is a good idea. it should be configurable at the
 * highest level with allowed step level overrides. and the same should be true for model. i think 7 days sounds
 * reasonable." Then, 2026-11-22: "retention is supposed to be configurable at the platform layer and something configurable
 * for all tasks"; "can retention actually be a # of tasks thing or a time thing ... because I realized a project might
 * complete or stall but we shouldn't lose run data in that case" ("10k runs"); and "like it needs to be configurable".
 *
 * The highest level is the app: what it gives the platform once (`WorkflowProject.settings`) holds for every workflow and
 * step, its own and the platform's (`system-workflows.ts`), over the platform's defaults. Below it, each is set, where it is
 * set, on a workflow (`defineWorkflow`) or on a step (`defineStep`, `defineSubWorkflow`, `defineWorkflowStep`). A step's
 * value is its own, else its workflow's. A workflow's is its own, else what the step that holds it in the workflow above
 * sets, else that workflow's, up to the top, else the app's, else the platform's default. So a step that is a workflow
 * hands its value down to every step under it.
 *
 * THE RETENTION SETTINGS ARE ALSO SET WHILE THE APP RUNS (`RUNTIME_SETTINGS`): a value stored on the app, a workflow or a step
 * (`StoredSetting`, the `workflow_settings` table, `storage/budgets.ts`) is that level's own and wins over the code's value
 * there, which is its default. The model is set in code alone. Pure, so a page and a run read the same answer.
 */
import type { StepDeclaration, WorkflowDeclaration } from './steps';

/** What the app, a workflow or a step may set for the steps under it. */
export interface InheritedSettings {
  /** How many days a run's records are kept after the run ended (`retention.ts`). */
  readonly retentionDays?: number;
  /** How many of a step's newest runs keep their records however long ago they ended (`retention.ts`). */
  readonly keepAtLeastRuns?: number;
  /** The model an agent step runs on (`AgentStep.model`). */
  readonly model?: string;
}

export type SettingName = keyof InheritedSettings;

/** Each setting's value once resolved: a model may be set nowhere. */
export interface SettingValues {
  readonly retentionDays: number;
  readonly keepAtLeastRuns: number;
  readonly model: string | null;
}

/**
 * Each setting where neither the app nor any workflow or step sets it: records kept 7 days, and each step's newest 10,000
 * runs however old (Alex, 2026-11-22: "10k runs"); no model, which an agent step cannot run without.
 */
export const PLATFORM_DEFAULTS: SettingValues = { retentionDays: 7, keepAtLeastRuns: 10_000, model: null };

/** The settings a page may set while the app runs; the model is set in code alone. */
export const RUNTIME_SETTINGS = ['retentionDays', 'keepAtLeastRuns'] as const;
export type RuntimeSettingName = (typeof RUNTIME_SETTINGS)[number];

/** Where a setting is set: the app, one workflow, or one step of one workflow. */
export type SettingLevel =
  | { readonly kind: 'app' }
  | { readonly kind: 'workflow'; readonly workflow: string }
  | { readonly kind: 'step'; readonly workflow: string; readonly step: string };

/** A value set while the app runs, at one level, and when; none (`value: null`) puts that level back to the code's value. */
export interface StoredSetting {
  readonly level: SettingLevel;
  readonly name: RuntimeSettingName;
  readonly value: number | null;
  readonly changedAt: number;
}

/** Where an effective value is set. */
export type SetOn = SettingLevel | { readonly kind: 'platform default' };

/** A setting's value for a step or a workflow, and where it is set. */
export interface Effective<A> {
  readonly value: A;
  readonly setOn: SetOn;
}

/** What the resolution reads of each declared workflow. */
export type SettingsDeclared = Pick<WorkflowDeclaration<unknown>, 'name' | SettingName> & {
  readonly steps: () => ReadonlyArray<Pick<StepDeclaration, 'name' | 'workflow' | SettingName>>;
};

/**
 * Everything a setting is resolved from: every declared workflow, what the app sets above them all, and the values set while
 * the app runs (none where nothing reads them, as for the model).
 */
export interface SettingsTree {
  readonly declared: ReadonlyArray<SettingsDeclared>;
  readonly app: InheritedSettings;
  readonly stored: ReadonlyArray<StoredSetting>;
}

/** A level as one comparable text, each part its own segment. Pure. */
const levelKey = (l: SettingLevel): string => (l.kind === 'app' ? 'app' : l.kind === 'workflow' ? `workflow\u0000${l.workflow}` : `step\u0000${l.workflow}\u0000${l.step}`);

/** Whether two levels are one. Pure. */
export const sameLevel = (a: SettingLevel, b: SettingLevel): boolean => levelKey(a) === levelKey(b);

/** The value stored at a level now, where one is and it is not back to the code's. Pure. */
export const storedAt = (stored: ReadonlyArray<StoredSetting>, level: SettingLevel, name: SettingName): number | null => {
  const found = stored.find((s) => s.name === name && sameLevel(s.level, level));
  return found === undefined ? null : found.value;
};

/** A level's own value: what is stored there now, else what its code sets. */
const ownAt = <N extends SettingName>(tree: SettingsTree, level: SettingLevel, name: N, code: InheritedSettings[N] | undefined): SettingValues[N] | undefined => {
  const stored = storedAt(tree.stored, level, name);
  return (stored !== null ? stored : code) as SettingValues[N] | undefined;
};

/** A setting above every workflow: the app's, stored or in code, else the platform's default. Pure. */
export const appSetting = <N extends SettingName>(tree: Pick<SettingsTree, 'app' | 'stored'>, name: N): Effective<SettingValues[N]> => {
  const own = ownAt({ ...tree, declared: [] }, { kind: 'app' }, name, tree.app[name]);
  return own !== undefined ? { value: own, setOn: { kind: 'app' } } : { value: PLATFORM_DEFAULTS[name], setOn: { kind: 'platform default' } };
};

/** Two parents of a workflow that would hand it different values: the declarations are at fault, said once. */
const faultsSaid = new Set<string>();

/**
 * A WORKFLOW'S VALUE OF A SETTING: its own, else from the step that holds it in the workflow above (that step's own, else
 * that workflow's), up to the top, else the app's, else the platform's default. A workflow held by two workflows that hand
 * it different values is a fault in their declarations: in tests it throws; live, it is said once, and the first, in the
 * order declared, holds. Pure but for that.
 */
export const workflowSetting = <N extends SettingName>(tree: SettingsTree, r: { readonly workflow: string; readonly name: N }, seen: ReadonlySet<string> = new Set()): Effective<SettingValues[N]> => {
  const own = ownAt(tree, { kind: 'workflow', workflow: r.workflow }, r.name, tree.declared.find((x) => x.name === r.workflow)?.[r.name]);
  if (own !== undefined) return { value: own, setOn: { kind: 'workflow', workflow: r.workflow } };
  const fallback = appSetting(tree, r.name);
  if (seen.has(r.workflow)) return fallback;
  const under = new Set([...seen, r.workflow]);
  const fromAbove = tree.declared.flatMap((parent) => parent.steps().filter((s) => s.workflow === r.workflow).map((s): Effective<SettingValues[N]> => {
    const set = ownAt(tree, { kind: 'step', workflow: parent.name, step: s.name }, r.name, s[r.name]);
    return set !== undefined ? { value: set, setOn: { kind: 'step', workflow: parent.name, step: s.name } } : workflowSetting(tree, { workflow: parent.name, name: r.name }, under);
  }));
  const first = fromAbove[0];
  if (first === undefined) return fallback;
  const other = fromAbove.find((x) => x.value !== first.value);
  if (other !== undefined) {
    const fault = `${r.workflow} is a step of workflows that hand it different values of ${r.name}: ${String(first.value)} and ${String(other.value)}`;
    if (process.env.NODE_ENV === 'test') throw new Error(fault);
    if (!faultsSaid.has(fault)) {
      faultsSaid.add(fault);
      console.error(`[settings] ${fault}; the first holds`);
    }
  }
  return first;
};

/** A step's value of a setting: its own, else its workflow's (`workflowSetting`). */
export const stepSetting = <N extends SettingName>(tree: SettingsTree, r: { readonly workflow: string; readonly step: string; readonly name: N }): Effective<SettingValues[N]> => {
  const own = ownAt(tree, { kind: 'step', workflow: r.workflow, step: r.step }, r.name, tree.declared.find((x) => x.name === r.workflow)?.steps().find((s) => s.name === r.step)?.[r.name]);
  if (own !== undefined) return { value: own, setOn: { kind: 'step', workflow: r.workflow, step: r.step } };
  return workflowSetting(tree, { workflow: r.workflow, name: r.name });
};

/** Why a retention setting's value is refused, none where it is good: days a positive number, runs a whole number from 0. Pure. */
export const settingValueRefusal = (name: RuntimeSettingName, value: number): string | null =>
  name === 'retentionDays'
    ? (Number.isFinite(value) && value > 0 ? null : `its records must be kept a positive number of days, not ${value}`)
    : (Number.isInteger(value) && value >= 0 ? null : `the runs it keeps at least must be a whole number from 0, not ${value}`);

/** Settings as written on the app, a workflow or a step, checked there (`settingValueRefusal`), a model a name. */
export const checkedSettings = (d: { readonly [K in SettingName]?: InheritedSettings[K] | undefined } & { readonly what: string }): InheritedSettings => {
  for (const name of RUNTIME_SETTINGS) {
    const value = d[name];
    const refusal = value === undefined ? null : settingValueRefusal(name, value);
    if (refusal !== null) throw new Error(`${d.what}: ${refusal}`);
  }
  if (d.model !== undefined && d.model.trim() === '') throw new Error(`${d.what}: its model is an empty name`);
  return {
    ...(d.retentionDays === undefined ? {} : { retentionDays: d.retentionDays }), ...(d.keepAtLeastRuns === undefined ? {} : { keepAtLeastRuns: d.keepAtLeastRuns }),
    ...(d.model === undefined ? {} : { model: d.model }),
  };
};
