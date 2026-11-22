/**
 * A STEP'S INHERITED SETTINGS IN THE WORDS ITS BOX SHOWS (`settings.ts`): the value, and where it is set, so nothing about
 * either is told by colour or by position alone. "keeps 7 days, at least 10,000 runs (set on the app)", "keeps 30 days (set on
 * this step), at least 10,000 runs (set on the app)", "model claude-opus-5-5 (set on this step)". Pure, with no React, so a
 * test reads it without a page.
 */
import type { Effective, SetOn } from '../settings';

/** Where a setting is set, in words, as the box of step `here.step` on `here.workflow`'s page says it. Pure. */
export const setOnWords = (setOn: SetOn, here: { readonly workflow: string; readonly step: string | null }): string =>
  setOn.kind === 'platform default' ? "the platform's default"
    : setOn.kind === 'app' ? 'set on the app'
      : setOn.kind === 'workflow' ? (here.step === null && setOn.workflow === here.workflow ? 'set on this workflow' : `set on ${setOn.workflow}`)
        : setOn.workflow === here.workflow && setOn.step === here.step ? 'set on this step'
          : `set on its step ${setOn.step} in ${setOn.workflow}`;

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** How long a step's records are kept and the fewest of its runs kept however old, and where each is set: once where both are set in one place. Pure. */
export const retentionWords = (kept: { readonly days: Effective<number>; readonly atLeastRuns: Effective<number> }, here: { readonly workflow: string; readonly step: string | null }): string => {
  const days = `keeps ${plural(kept.days.value, 'day', 'days')}`;
  const runs = `at least ${plural(kept.atLeastRuns.value, 'run', 'runs')}`;
  const daysOn = setOnWords(kept.days.setOn, here);
  const runsOn = setOnWords(kept.atLeastRuns.setOn, here);
  return daysOn === runsOn ? `${days}, ${runs} (${daysOn})` : `${days} (${daysOn}), ${runs} (${runsOn})`;
};

/** The model a step's agents run on, and where that is set; none set says so, since such a step fails before its agent. Pure. */
export const modelWords = (model: Effective<string | null>, here: { readonly workflow: string; readonly step: string | null }): string =>
  model.value === null ? `no model set (${setOnWords(model.setOn, here)}): its agent steps fail until one is` : `model ${model.value} (${setOnWords(model.setOn, here)})`;
