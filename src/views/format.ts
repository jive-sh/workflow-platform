/** HOW THE DASHBOARD WRITES FIGURES AND TIMES. Pure, so it is tested alone; no figure is written two ways. */

/** A duration in the largest units that keep it short: "42 s", "3 min 5 s", "2 h 4 min". */
export const duration = (seconds: number): string => {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ${Math.round(seconds - minutes * 60)} s`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes - hours * 60} min`;
};

/** A count in thousands or millions past 10,000: "9,812", "48k", "3.1M". */
export const compact = (n: number): string => {
  if (n < 10_000) return Math.round(n).toLocaleString('en-US');
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
};

/** A percent to one place, cut rather than rounded, so 94.96 never reads as 95: "94.9%", "89%". */
export const percentCut = (percent: number): string => `${Math.floor(percent * 10) / 10}%`;

const pad = (n: number) => String(n).padStart(2, '0');

/** A time as the clock on this device shows it, with the date when it is not today: "5:04 AM", "Nov 11, 5:04 AM". */
export const localTime = (unixSeconds: number, now: number = Date.now() / 1000): string => {
  const at = new Date(unixSeconds * 1000);
  const today = new Date(now * 1000);
  const time = at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return at.toDateString() === today.toDateString() ? time : `${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`;
};

/** A time with how long ago it was beside it: "5:04 AM · 12 min ago". */
export const whenAgo = (unixSeconds: number, now: number = Date.now() / 1000): string =>
  `${localTime(unixSeconds, now)} · ${duration(Math.max(0, now - unixSeconds))} ago`;

/** A 24-hour clock time, for a window's start: "05:04". */
export const clockTime = (unixSeconds: number): string => {
  const at = new Date(unixSeconds * 1000);
  return `${pad(at.getHours())}:${pad(at.getMinutes())}`;
};
