/**
 * THE SETTINGS A WORKFLOW TREE INHERITS: how long its records are kept, and the model its agent steps run on. Alex,
 * 2026-11-21: "time based retention is a good idea. it should be configurable at the highest level with allowed step level
 * overrides. and the same should be true for model. i think 7 days sounds reasonable."
 *
 * Each is set, where it is set, on a workflow (`defineWorkflow`) or on a step (`defineStep`, `defineSubWorkflow`,
 * `defineWorkflowStep`). A step's value is its own, else its workflow's. A workflow's is its own, else what the step that
 * holds it in the workflow above sets, else that workflow's, up to the top, else the platform's default. So a step that is a
 * workflow hands its value down to every step under it. Pure, so a page and a run read the same answer.
 */
import type { StepDeclaration, WorkflowDeclaration } from './steps';

/** What a workflow or a step may set for the steps under it. */
export interface InheritedSettings {
  /** How many days a run's records are kept after the run ended (`retention.ts`). */
  readonly retentionDays?: number;
  /** The model an agent step runs on (`AgentStep.model`). */
  readonly model?: string;
}

export type SettingName = keyof InheritedSettings;

/** Each setting's value once resolved: a model may be set nowhere. */
export interface SettingValues {
  readonly retentionDays: number;
  readonly model: string | null;
}

/** Each setting where no workflow or step sets it: records kept 7 days; no model, which an agent step cannot run without. */
export const PLATFORM_DEFAULTS: SettingValues = { retentionDays: 7, model: null };

/** Where an effective value is set. */
export type SetOn =
  | { readonly kind: 'step'; readonly workflow: string; readonly step: string }
  | { readonly kind: 'workflow'; readonly workflow: string }
  | { readonly kind: 'platform default' };

/** A setting's value for a step or a workflow, and where it is set. */
export interface Effective<A> {
  readonly value: A;
  readonly setOn: SetOn;
}

/** What the resolution reads of each declared workflow. */
export type SettingsDeclared = Pick<WorkflowDeclaration<unknown>, 'name' | 'retentionDays' | 'model'> & {
  readonly steps: () => ReadonlyArray<Pick<StepDeclaration, 'name' | 'workflow' | 'retentionDays' | 'model'>>;
};

/** A value as set on a declaration, as the resolved type: a set value is never none. */
const setValue = <N extends SettingName>(value: NonNullable<InheritedSettings[N]>): SettingValues[N] => value as SettingValues[N];

/** Two parents of a workflow that would hand it different values: the declarations are at fault, said once. */
const faultsSaid = new Set<string>();

/**
 * A WORKFLOW'S VALUE OF A SETTING: its own, else from the step that holds it in the workflow above (that step's own, else
 * that workflow's), up to the top, else the platform's default. A workflow held by two workflows that hand it different
 * values is a fault in their declarations: in tests it throws; live, it is said once, and the first, in the order
 * declared, holds. Pure but for that.
 */
export const workflowSetting = <N extends SettingName>(declared: ReadonlyArray<SettingsDeclared>, r: { readonly workflow: string; readonly name: N }, seen: ReadonlySet<string> = new Set()): Effective<SettingValues[N]> => {
  const own = declared.find((x) => x.name === r.workflow)?.[r.name];
  if (own !== undefined) return { value: setValue<N>(own), setOn: { kind: 'workflow', workflow: r.workflow } };
  const fallback: Effective<SettingValues[N]> = { value: PLATFORM_DEFAULTS[r.name], setOn: { kind: 'platform default' } };
  if (seen.has(r.workflow)) return fallback;
  const under = new Set([...seen, r.workflow]);
  const fromAbove = declared.flatMap((parent) => parent.steps().filter((s) => s.workflow === r.workflow).map((s): Effective<SettingValues[N]> => {
    const set = s[r.name];
    return set !== undefined ? { value: setValue<N>(set), setOn: { kind: 'step', workflow: parent.name, step: s.name } } : workflowSetting(declared, { workflow: parent.name, name: r.name }, under);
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
export const stepSetting = <N extends SettingName>(declared: ReadonlyArray<SettingsDeclared>, r: { readonly workflow: string; readonly step: string; readonly name: N }): Effective<SettingValues[N]> => {
  const own = declared.find((x) => x.name === r.workflow)?.steps().find((s) => s.name === r.step)?.[r.name];
  if (own !== undefined) return { value: setValue<N>(own), setOn: { kind: 'step', workflow: r.workflow, step: r.step } };
  return workflowSetting(declared, { workflow: r.workflow, name: r.name });
};

/** A definition's settings, checked where they are written: a retention a positive number of days, a model a name. */
export const checkedSettings = (d: InheritedSettings & { readonly what: string }): InheritedSettings => {
  if (d.retentionDays !== undefined && !(Number.isFinite(d.retentionDays) && d.retentionDays > 0)) throw new Error(`${d.what}: its records must be kept a positive number of days, not ${d.retentionDays}`);
  if (d.model !== undefined && d.model.trim() === '') throw new Error(`${d.what}: its model is an empty name`);
  return { ...(d.retentionDays === undefined ? {} : { retentionDays: d.retentionDays }), ...(d.model === undefined ? {} : { model: d.model }) };
};
