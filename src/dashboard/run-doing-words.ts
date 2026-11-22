/**
 * A WORKFLOW'S GOING RUNS IN WORDS, EACH BY WHAT IT IS DOING (`views/runs-now.ts` `RunDoing`): "4 runs going: 1 with an
 * agent, 2 waiting for an agent (limit 1), 1 in Verify". The counts add up to the runs going. Pure, with no React and no
 * JSX, so a test reads it without a page.
 */
import type { RunDoing, RunsDoing } from '../views/runs-now';

const runsWord = (n: number) => `${n} run${n === 1 ? '' : 's'}`;

/** One count's words; a wait for an agent names the agents' limit it waits on where the workflow has one. */
const countWords = (c: RunsDoing, agentsLimit: number | null): string => `${c.runs} ${doingWords(c.doing, agentsLimit)}`;

const doingWords = (d: RunDoing, agentsLimit: number | null): string =>
  d.kind === 'waiting for an agent' ? `waiting for an agent${agentsLimit === null ? '' : ` (limit ${agentsLimit})`}`
    : d.kind === 'in a step' ? `in ${d.step}`
    : d.kind === 'waiting at a step' ? `waiting at ${d.step}`
      : d.kind;

/**
 * A workflow's going runs and what each is doing. One that uses agents always says how many have one, none included, so its
 * agent count is never missing; its agents' limit is the one its runs' waits for an agent count against.
 */
export const runsGoingWords = (r: { readonly runs: number; readonly doing: ReadonlyArray<RunsDoing>; readonly usesAgents: boolean; readonly agentsLimit: number | null }): string => {
  if (r.runs === 0) return 'no run going';
  const counts = r.usesAgents && !r.doing.some((c) => c.doing.kind === 'with an agent') ? [{ doing: { kind: 'with an agent' as const }, runs: 0 }, ...r.doing] : r.doing;
  return `${runsWord(r.runs)} going: ${counts.map((c) => countWords(c, r.agentsLimit)).join(', ')}`;
};
