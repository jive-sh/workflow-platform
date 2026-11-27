import { describe, expect, it } from 'bun:test';
import { describeFailure } from './failure';
import { isOutsideFailure, OutsideServiceUnavailable } from './outside-failure';

describe('an outcome an outside service failed', () => {
  it('is read from the error a step fails with, as its run outcome words it', () => {
    const failure = new OutsideServiceUnavailable({ service: 'jev', reason: 'Unknown model: jev-latest' });
    expect(isOutsideFailure(`failed: ${describeFailure(failure)}`)).toBe(true);
  });

  it("is read from Claude's own limit words, whatever error carries them", () => {
    expect(isOutsideFailure("failed: WriterError: reason=claude failed: You've hit your weekly limit · resets 6am (UTC)")).toBe(true);
    expect(isOutsideFailure('failed: JudgeError: reason=Claude usage limit reached')).toBe(true);
    expect(isOutsideFailure('failed: AgentError: 429 Rate limit exceeded')).toBe(true);
  });

  it('is never a run that did its work and ended without success', () => {
    expect(isOutsideFailure('failed: WriterError: reason=the draft does not parse')).toBe(false);
    expect(isOutsideFailure('after 2 drafts, no candidate wins: a usage limit rule')).toBe(false);
    expect(isOutsideFailure('stood down')).toBe(false);
  });
});
