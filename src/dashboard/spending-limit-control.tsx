'use client';

/**
 * THE SPENDING LIMIT ON THE PAGE (`spending-limit.ts`): what it is set to with − and +, the week's reading against it, whether
 * it withholds every agent, and whether the reading is stale, each in words (`spending-words.ts`). A click shows at once, as
 * asked, until the page's next reading says the same; a failed one says why.
 */
import { useEffect, useState } from 'react';
import type { SpendingLimitState } from '../spending-limit';
import { spendingSettingWords, spendingStaleWords, spendingVerdictWords } from './spending-words';

export interface SpendingLimitControlProps {
  readonly spending: SpendingLimitState;
  readonly now: number;
  /** Stores a new limit, a whole percent from 0 to 100; with none the limit shows without buttons. */
  readonly setSpendingLimit?: (weekPercent: number) => Promise<void>;
}

const WHY = 'While the newest good reading of the week is at or past this percent, no run of any workflow is given an agent, and a run holding one ends before its next agent call, its task back in its queue. A failed or late reading never lifts it.';

export function SpendingLimitControl({ spending, now, setSpendingLimit }: SpendingLimitControlProps) {
  const [asked, setAsked] = useState<number | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (asked !== null && asked === spending.limitPercent && spending.setAt !== null) setAsked(null);
  }, [asked, spending.limitPercent, spending.setAt]);
  const shown = asked === null ? spending.limitPercent : asked;
  const set = (to: number) => {
    if (setSpendingLimit === undefined) return;
    setAsked(to);
    setFailed(null);
    setSpendingLimit(to).catch((e: unknown) => { setAsked(null); setFailed(e instanceof Error ? e.message : String(e)); });
  };
  const stale = spendingStaleWords(spending, now);
  return (
    <div className="wp-spending">
      <span className="wp-limit" title={WHY}>
        {setSpendingLimit === undefined ? null : <button type="button" aria-label="Lower the spending limit" disabled={shown <= 0} onClick={() => set(shown - 1)}>−</button>}
        <span>{spendingSettingWords({ limitPercent: shown, setAt: asked === null ? spending.setAt : now })}</span>
        {setSpendingLimit === undefined ? null : <button type="button" aria-label="Raise the spending limit" disabled={shown >= 100} onClick={() => set(shown + 1)}>+</button>}
        {failed === null ? null : <span className="wp-bad">not saved: {failed}</span>}
      </span>
      <p className={spending.holds ? 'wp-line wp-bad' : 'wp-line'}>{spendingVerdictWords(spending, now)}</p>
      {stale === null ? null : <p className="wp-line wp-bad">{stale}</p>}
    </div>
  );
}
