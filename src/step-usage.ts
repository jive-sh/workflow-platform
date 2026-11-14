/**
 * THE STEP A PIECE OF CODE IS WORKING FOR, as the project's code reads it to pass to its process starter: the step's meter
 * inside a step (`step-meter.ts`). Outside a step, in a process a step started, the step record it was told about by the
 * project's `stepRecordVariable` gets its compiles: that process's CPU reaches the step through the process's own usage.
 */
import { Context, Effect } from 'effect';
import type { UsageSink } from './project';
import { isCompile } from './step-meter';

export const makeStepUsage = (options: { readonly variable: string; readonly addStepCompile: (record: number) => void }) => {
  const startedFor = Number(process.env[options.variable]);
  const processSink: UsageSink | null = Number.isInteger(startedFor) && startedFor > 0
    ? { record: startedFor, add: (u) => { if (isCompile(u)) options.addStepCompile(startedFor); } }
    : null;

  const CurrentStepUsage = Context.Reference<UsageSink | null>('CurrentStepUsage', { defaultValue: () => processSink });

  /** `go` given where its processes' usage goes; for code that starts one from a Promise. */
  const withStepUsage = <A, E, R>(go: (usage: UsageSink | null) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(CurrentStepUsage, go);

  return { CurrentStepUsage, withStepUsage };
};
