'use client';

/**
 * THE PROJECT'S TWO MACHINE CONTROLS, where it gives them: its one CPU limit with − and +, and the stop of everything it
 * runs, with the resume that undoes it. Generic to any project on the platform: the platform holds the CPU limit
 * (`cpu-limit/limiter.ts`), and a run limit of 0 on every workflow is how everything stops. Each control says what it does
 * in words, and a click that failed says why.
 */
import { useState } from 'react';
import { localTime } from '../views/format';

export interface MachineControlsProps {
  /** The CPU limit now, and how many threads the machine has: the most it can be set to. */
  readonly cpu: { readonly limit: number; readonly threads?: number };
  /** When everything was stopped, unix seconds; none while the project runs. */
  readonly stopped: { readonly at: number } | null;
  readonly now: number;
  /** Stores a new CPU limit; with none the limit shows without buttons. */
  readonly setCpuLimit?: (limit: number) => Promise<void>;
  /** Stops everything the project runs, and resumes it; with neither, no button shows. */
  readonly stopEverything?: () => Promise<void>;
  readonly resume?: () => Promise<void>;
}

export function MachineControls({ cpu, stopped, now, setCpuLimit, stopEverything, resume }: MachineControlsProps) {
  const [asked, setAsked] = useState<number | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const doing = (what: Promise<void>) => { setFailed(null); what.catch((e: unknown) => { setAsked(null); setFailed(e instanceof Error ? e.message : String(e)); }); };
  const limit = asked !== null && asked !== cpu.limit ? asked : cpu.limit;
  const change = (to: number) => {
    if (setCpuLimit === undefined) return;
    setAsked(to);
    doing(setCpuLimit(to));
  };
  const why = 'How many CPU-heavy processes run at once. Takes effect on new work at once; running work finishes.';
  if (setCpuLimit === undefined && stopEverything === undefined && resume === undefined) return null;
  return (
    <div className="wp-machine">
      {setCpuLimit === undefined ? null : (
        <span className="wp-limit" title={why}>
          <button type="button" aria-label="Lower the CPU limit" disabled={limit <= 1} onClick={() => change(limit - 1)}>−</button>
          <span>CPU limit: {limit}{cpu.threads === undefined ? '' : ` of ${cpu.threads}`}</span>
          <button type="button" aria-label="Raise the CPU limit" disabled={cpu.threads !== undefined && limit >= cpu.threads} onClick={() => change(limit + 1)}>+</button>
        </span>
      )}
      {stopped === null
        ? (stopEverything === undefined ? null : <button type="button" className="wp-stop" title="Stops every process of the project and sets every limit aside until you resume." onClick={() => doing(stopEverything())}>Stop everything</button>)
        : (resume === undefined ? null : <button type="button" className="wp-stop" title="Puts the limits back and starts the work again." onClick={() => doing(resume())}>Resume</button>)}
      {stopped === null ? null : <span className="wp-bad">Everything stopped at {localTime(stopped.at, now)}; the limits are set aside.</span>}
      {failed === null ? null : <span className="wp-bad">not done: {failed}</span>}
    </div>
  );
}
