/**
 * WHY A STEP ENDED AS IT DID, IN A LINE, on every step record: what outcomes are counted by, per workflow and step. A step
 * can say how its result gives its reason (`defineStep`'s `reason`); otherwise `standardReason` reads it from the result's
 * own words. A failure's reason is its error's first line, and an interruption's is "interrupted". Dependency-free, so a
 * page can import it.
 */

/** The most a reason keeps, so reasons compare and count. */
export const REASON_CHARACTERS = 160;

/** A text as one comparable line: its first line, cut short. Pure. */
export const oneLine = (text: string): string => {
  const first = text.trim().split('\n')[0]!.trim();
  return first.length <= REASON_CHARACTERS ? first : `${first.slice(0, REASON_CHARACTERS - 1)}…`;
};

/**
 * A result's reason, read from its own words: a text is its own reason; an object gives its `reason`, `why` or `outcome`,
 * the first that is a text; an empty `Option` or none found nothing; anything else succeeded with no words of its own. Pure.
 */
export const standardReason = (result: unknown): string => {
  if (typeof result === 'string') return oneLine(result);
  if (result === null || result === undefined) return 'found nothing';
  if (typeof result === 'object') {
    const r = result as { readonly reason?: unknown; readonly why?: unknown; readonly outcome?: unknown; readonly _tag?: unknown };
    for (const words of [r.reason, r.why, r.outcome]) if (typeof words === 'string' && words.trim() !== '') return oneLine(words);
    if (r._tag === 'None') return 'found nothing';
  }
  return 'succeeded';
};
