/**
 * THE CPU LIMIT'S ARITHMETIC, pure: how many more may start, what project work uses from the system's process list, and
 * which running work to pause or resume to keep it to the limit. `limiter.ts` reads the system and the pool and asks these.
 */

/**
 * HOW MANY MORE MAY START, IN THREADS: the limit less what project work is using, as read, less the slots taken since, and
 * never more than the limit less the slots held. So every process of the project, any started without a slot included,
 * counts against the limit, and a slot whose process uses two threads counts as two. With nothing held one may always
 * start, so work the limit cannot see never stops the line for good. Pure.
 */
export const roomInThreads = (limit: number, held: number, justTaken: number, using: number): number => {
  const byCount = Math.max(0, limit - held);
  const byUse = Math.max(0, Math.floor(limit - using - justTaken + 1e-9));
  return held === 0 ? Math.min(byCount, Math.max(1, byUse)) : Math.min(byCount, byUse);
};

/**
 * A SLOT HELD THIS LONG IS REPORTED AS STUCK, by name: at 22:12 UTC on 2026-11-11 the first project's figures steps had held
 * both slots for 27 and 19 minutes, on a slow query, and nothing said so while 62 waited. A real compile takes seconds.
 */
export const STUCK_AFTER_SECONDS = 15 * 60;

/** The held slots taken before `now - STUCK_AFTER_SECONDS`, oldest first. Pure. */
export const stuckSlots = <S extends { readonly since: number }>(held: ReadonlyArray<S>, now: number): ReadonlyArray<S> =>
  held.filter((h) => now - h.since >= STUCK_AFTER_SECONDS).sort((a, b) => a.since - b.since);

/** `ps`'s cumulative CPU time in seconds: "1:02.50" or "1:02:03". Pure. */
export const cpuTimeSeconds = (time: string): number => time.trim().split(':').reduce((total, part) => total * 60 + Number(part), 0);

/** `ps`'s CPU time (`[[d-]h:]m:s.cc`, minutes past 59 allowed) in seconds. Pure. */
export const cpuSeconds = (time: string): number => {
  const [days, rest] = time.includes('-') ? [Number(time.split('-')[0]), time.split('-')[1]!] : [0, time];
  return days * 86_400 + rest.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
};

/** What a reader calls a process: the file it runs (`job-runner.ts`, `CL.EXE`), else its program and first word (`node tsc`). Pure. */
export const processName = (command: string): string => {
  const words = command.split(/\s+/);
  const file = words.find((word, i) => i > 0 && /\.(?:ts|exe|cpp)$/i.test(word));
  if (file !== undefined) return file.split(/[/\\]/).pop() ?? file;
  const program = (words[0] ?? '').split('/').pop() ?? '';
  const first = words.slice(1).find((word) => word !== '' && !word.startsWith('-'));
  return first === undefined ? program : `${program} ${first.split('/').pop() ?? first}`;
};

export interface ProjectUse {
  readonly machine: number;
  readonly service: number;
  readonly project: number;
  readonly top: string;
}

/** How a project tells its own processes from the rest of the machine's, by command line. */
export interface ProcessKinds {
  /** A process of the service whatever its group (its Wine servers, say). */
  readonly ofTheService: (command: string) => boolean;
  /** What runs in the project's folders without being its work: a coding session's own process, an application. */
  readonly notProjectWork: (command: string) => boolean;
}

/**
 * The machine's, the service's and project work's use from `ps`'s lines (pid, group, CPU, command), in whole threads, with
 * project work's busiest named. Project work is the service's process group, what `kinds` counts as the service's, and every
 * process running in the project's folders however it was started, but what `kinds` says is not project work. `inProject`
 * says whether a pid runs in the project's folders. Pure.
 */
export const readUse = (ps: string, serviceGroup: number, inProject: (pid: number) => boolean, kinds: ProcessKinds): ProjectUse => {
  let machine = 0;
  let service = 0;
  let project = 0;
  const busiest = new Map<string, number>();
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/.exec(line);
    if (m === null) continue;
    const cores = Number(m[3]) / 100;
    machine += cores;
    const command = m[4]!;
    const ofTheService = Number(m[2]) === serviceGroup || kinds.ofTheService(command);
    if (ofTheService) service += cores;
    if (!ofTheService && (kinds.notProjectWork(command) || !inProject(Number(m[1])))) continue;
    project += cores;
    const name = processName(command);
    busiest.set(name, (busiest.get(name) ?? 0) + cores);
  }
  const top = [...busiest.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, n]) => `${name} ${n.toFixed(1)}`).join(', ');
  return { machine, service, project, top };
};

/**
 * `ps`'s lines (pid, group, %cpu, CPU time, command) as pid, group, percent and command, the percent the CPU time each used
 * since `before`, `seconds` ago: a process started since counts all of its time. Without `before`, `%cpu` as it is. Pure.
 *
 * WHY: `%cpu` on macOS is a decaying average, so a sample missed every burst between two. On 2026-11-07 at 03:20 UTC the
 * kernel's busy cores, every 5 s, were 6.3 3.2 2.3 2.1 2.7 2.0 2.2 2.9 3.6 4.9 5.0 3.0, and `%cpu` summed 6.0 3.8 2.6 1.4 1.6
 * 1.5 1.4 1.9 2.1 2.7 4.1 1.9: under by a fifth, by over a core at 03:20.
 */
export const usedSince = (ps: string, before: ReadonlyMap<number, number> | null, seconds: number): { readonly lines: string; readonly times: ReadonlyMap<number, number> } => {
  const times = new Map<number, number>();
  const lines = ps.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.*)$/.exec(line);
    if (m === null) return [];
    const pid = Number(m[1]);
    const used = cpuSeconds(m[4]!);
    times.set(pid, used);
    const was = before?.get(pid);
    // A pid used again by a newer process has less time than the one before it had.
    const percent = before === null ? Number(m[3]) : (100 * (was === undefined || was > used ? used : used - was)) / seconds;
    return [`${pid} ${m[2]} ${percent.toFixed(1)} ${m[5]}`];
  });
  return { lines: lines.join('\n'), times };
};

/** How often running work is held to the limit (`limiter.ts` `holdToTheLimit`). */
export const HOLD_EVERY_MS = 2_000;
/** Over the limit by more than this pauses slots: `ps`'s times are in hundredths of a second. */
const OVER_BY = 0.25;
/** A slot using less than this is not worth pausing: pausing it would not bring project work down. */
const WORTH_PAUSING = 0.2;
/** A slot paused this long is resumed even if it does not fit, so work the limit cannot pause never stops one for good. */
export const LONGEST_PAUSE_SECONDS = 60;

export interface PausableSlot {
  readonly id: number;
  readonly taken: number;
  /** What its processes used over the last reading, in threads. */
  readonly use: number;
  /** When it was paused, and what it used just before; null while it runs. */
  readonly paused: number | null;
  readonly pausedUse: number | null;
}

/**
 * Which slots to pause, and which to resume, now. Over the limit, the newest running slots that use something are paused
 * until what is left fits, at the first reading over: two in a row let `tsc` and test runs over for 4 s a time, and sample
 * averages over the limit (2026-11-07, 6 readings in 101). A paused slot resumes, oldest first, only once what it used
 * before fits: resumed when project work was merely under, `tsc` came back at 2 threads and put it over again. Pure.
 */
export const pauseOrResume = (limit: number, using: number, slots: ReadonlyArray<PausableSlot>, now: number): { readonly pause: ReadonlyArray<number>; readonly resume: number | null } => {
  if (using > limit + OVER_BY) {
    const pause: number[] = [];
    let left = using;
    for (const s of slots.filter((x) => x.paused === null && x.use >= WORTH_PAUSING).sort((a, b) => b.taken - a.taken)) {
      if (left <= limit) break;
      pause.push(s.id);
      left -= s.use;
    }
    return { pause, resume: null };
  }
  const oldest = slots.filter((s) => s.paused !== null).sort((a, b) => a.paused! - b.paused!)[0];
  if (oldest === undefined) return { pause: [], resume: null };
  const fits = using + (oldest.pausedUse ?? 1) <= limit;
  return { pause: [], resume: fits || now - oldest.paused! >= LONGEST_PAUSE_SECONDS ? oldest.id : null };
};

/** Every process under `root`, `root` first, from `ps`'s pid and parent pid lines. Pure. */
export const processTree = (ps: string, root: number): ReadonlyArray<number> => {
  const children = new Map<number, number[]>();
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)/.exec(line);
    if (m !== null) children.set(Number(m[2]), [...(children.get(Number(m[2])) ?? []), Number(m[1])]);
  }
  const tree = [root];
  for (let i = 0; i < tree.length; i++) tree.push(...(children.get(tree[i]!) ?? []));
  return tree;
};
