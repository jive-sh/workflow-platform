/**
 * A WORKFLOW'S GOING RUNS IN WORDS, EACH BY WHAT IT IS DOING (`views/runs-now.ts` `RunDoing`): "3 runs going: 1 holding
 * an agent, 2 in Repair names". The counts add up to the runs going. Pure, with no React and no
 * JSX, so a test reads it without a page.
 */
import type { RunDoing, RunsDoing } from '../views/runs-now';

const runsWord = (n: number) => `${n} run${n === 1 ? '' : 's'}`;

/** One count's words; runs holding an agent name the agents' limit they hold them under, where the workflow has one. */
const countWords = (c: RunsDoing, agentsLimit: number | null): string => `${c.runs} ${doingWords(c.doing, agentsLimit)}`;

const doingWords = (d: RunDoing, agentsLimit: number | null): string =>
  d.kind === 'holding an agent' ? `holding an agent${agentsLimit === null ? '' : ` (limit ${agentsLimit})`}`
    : d.kind === 'in a step' ? `in ${d.step}`
    : d.kind === 'waiting at a step' ? `waiting at ${d.step}`
      : d.kind;

/** Its counts, with one of runs holding an agent, none included, where it uses agents: its agent count is never missing. Pure. */
const withAgentCount = (r: { readonly doing: ReadonlyArray<RunsDoing>; readonly usesAgents: boolean }): ReadonlyArray<RunsDoing> =>
  r.usesAgents && !r.doing.some((c) => c.doing.kind === 'holding an agent') ? [{ doing: { kind: 'holding an agent' }, runs: 0 }, ...r.doing] : r.doing;

/**
 * A workflow's going runs and what each is doing. One that uses agents always says how many hold one, none included, so its
 * agent count is never missing; its agents' limit is the one its runs' claims count against.
 */
export const runsGoingWords = (r: { readonly runs: number; readonly doing: ReadonlyArray<RunsDoing>; readonly usesAgents: boolean; readonly agentsLimit: number | null }): string => {
  if (r.runs === 0) return 'no run going';
  const counts = withAgentCount(r);
  return `${runsWord(r.runs)} going: ${counts.map((c) => countWords(c, r.agentsLimit)).join(', ')}`;
};

/**
 * A WORKFLOW'S GOING RUNS AS LINES, one a state, each its count and its words, as the page's Runs section adds them up to
 * the runs going; its agents' limit is on the Limits section. One that uses agents always has its line of runs holding an
 * agent, none included. Pure.
 */
export const runsDoingLines = (r: { readonly doing: ReadonlyArray<RunsDoing>; readonly usesAgents: boolean }): ReadonlyArray<{ readonly runs: number; readonly words: string }> => {
  const counts = withAgentCount(r);
  return counts.map((c) => ({ runs: c.runs, words: doingWords(c.doing, null) }));
};
