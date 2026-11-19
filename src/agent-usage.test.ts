import { describe, expect, it } from 'bun:test';
import { limitDetail, readWords, usedWords } from './dashboard/agent-usage';
import { localTime } from './views/format';

const NOW = 1_795_000_000;
const HOUR = 3600;

describe("what the agents' account has used, in words", () => {
  it('says the share used as a whole percent', () => {
    expect(usedWords({ usedPercent: 40.6 })).toBe('41% used');
  });

  it.each([
    {
      name: 'a limit with a pace line that runs out before its reset',
      limit: { label: 'Week', usedPercent: 41, resetsAt: NOW + 140 * HOUR, pacePercent: 15.83, runsOutAt: NOW + 44 * HOUR },
      detail: `pace line 15.8% · resets ${localTime(NOW + 140 * HOUR, NOW)} · at this rate it runs out ${localTime(NOW + 44 * HOUR, NOW)}, 96 h before the reset`,
    },
    {
      name: 'a limit that lasts to its reset',
      limit: { label: 'Week', usedPercent: 10, resetsAt: NOW + 20 * HOUR, pacePercent: 80, runsOutAt: NOW + 90 * HOUR },
      detail: `pace line 80.0% · resets ${localTime(NOW + 20 * HOUR, NOW)} · at this rate it lasts to the reset`,
    },
    {
      name: 'a limit with only a reset',
      limit: { label: '5-hour window', usedPercent: 0, resetsAt: NOW + 2 * HOUR, pacePercent: null, runsOutAt: null },
      detail: `resets ${localTime(NOW + 2 * HOUR, NOW)}`,
    },
    { name: 'a limit the account says nothing more of', limit: { label: 'Week', usedPercent: 5, resetsAt: null, pacePercent: null, runsOutAt: null }, detail: '' },
  ])('writes beside $name only what is known of it', ({ limit, detail }) => {
    expect(limitDetail(limit, NOW)).toBe(detail);
  });

  it('says when the figures were read, and that none has been', () => {
    expect(readWords({ readAt: NOW - 180 }, NOW)).toBe(`read ${localTime(NOW - 180, NOW)} · 3 min 0 s ago`);
    expect(readWords({ readAt: null }, NOW)).toBe('never read');
  });
});
