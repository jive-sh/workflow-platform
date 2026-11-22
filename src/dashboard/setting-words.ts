/**
 * A STEP'S INHERITED SETTINGS IN THE WORDS ITS BOX SHOWS (`settings.ts`): the value, and where it is set, so nothing about
 * either is told by colour or by position alone. "keeps 7 days (set on Decompile game)", "model claude-opus-5-5 (set on
 * this step)". Pure, with no React, so a test reads it without a page.
 */
import type { Effective, SetOn } from '../settings';

/** Where a setting is set, in words, as the box of step `here.step` on `here.workflow`'s page says it. Pure. */
export const setOnWords = (setOn: SetOn, here: { readonly workflow: string; readonly step: string }): string =>
  setOn.kind === 'platform default' ? "the platform's default"
    : setOn.kind === 'workflow' ? `set on ${setOn.workflow}`
      : setOn.workflow === here.workflow && setOn.step === here.step ? 'set on this step'
        : `set on its step ${setOn.step} in ${setOn.workflow}`;

/** How long a step's records are kept, and where that is set. Pure. */
export const retentionWords = (kept: Effective<number>, here: { readonly workflow: string; readonly step: string }): string =>
  `keeps ${kept.value.toLocaleString('en-US')} day${kept.value === 1 ? '' : 's'} (${setOnWords(kept.setOn, here)})`;

/** The model a step's agents run on, and where that is set; none set says so, since such a step fails before its agent. Pure. */
export const modelWords = (model: Effective<string | null>, here: { readonly workflow: string; readonly step: string }): string =>
  model.value === null ? `no model set (${setOnWords(model.setOn, here)}): its agent steps fail until one is` : `model ${model.value} (${setOnWords(model.setOn, here)})`;
