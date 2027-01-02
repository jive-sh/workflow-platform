import { dlopen } from "bun:ffi";
import { Option } from "effect";
import { LINUX_C_LIBRARIES } from "./c-libraries";

/**
 * CLOSING THE WORKER TO THE OTHER PROCESSES OF ITS USER. On Linux, any process of the same user may read another one's
 * starting environment (`/proc/<pid>/environ`, [proc_pid_environ(5)](https://man7.org/linux/man-pages/man5/proc_pid_environ.5.html))
 * and, where the kernel's Yama setting doesn't forbid it, its memory (`/proc/<pid>/mem`): a program a step starts could
 * take the machine's session from the worker. `prctl(PR_SET_DUMPABLE, 0)` ([prctl(2)](https://man7.org/linux/man-pages/man2/prctl.2.html))
 * makes the whole process, every thread of it, undumpable: the kernel then lets only a process with `CAP_SYS_PTRACE`
 * read those files or attach to it ([ptrace(2)](https://man7.org/linux/man-pages/man2/ptrace.2.html), "Ptrace access mode
 * checking"), and writes no core dump of it ([core(5)](https://man7.org/linux/man-pages/man5/core.5.html)). The process
 * itself still reads its own files, and a program it starts is dumpable again, since `execve` gives it a memory of its own.
 * The kernel sets it back only when the process changes its user or group, or runs a set-user-ID or set-group-ID program
 * or one with more file capabilities, none of which a worker does.
 *
 * Other systems have no `/proc` to read another process's memory from, so there this does nothing.
 */

/** `PR_GET_DUMPABLE` and `PR_SET_DUMPABLE` in Linux's `<linux/prctl.h>`. */
const PR_GET_DUMPABLE = 3;
const PR_SET_DUMPABLE = 4;

export interface ClosedProcessInput {
  /** The system this runs on: only Linux is closed. */
  readonly platform: NodeJS.Platform;
  /** The C libraries to find `prctl` in, the first that loads serving. */
  readonly libraries: ReadonlyArray<string>;
}

/** This process, on the C libraries of the images a Linux machine may run. */
export const CLOSED_PROCESS_DEFAULTS: ClosedProcessInput = { platform: process.platform, libraries: LINUX_C_LIBRARIES };

/** `prctl` of the first C library that loads, with the option and its one argument; none where none loads. */
const openPrctl = (libraries: ReadonlyArray<string>): Option.Option<(option: number, argument: number) => number> => {
  for (const path of libraries) {
    try {
      const { prctl } = dlopen(path, { prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" } }).symbols;
      return Option.some((option: number, argument: number) => prctl(option, argument, 0, 0, 0));
    } catch {
      // Not this machine's C library: the next one is tried.
    }
  }
  return Option.none();
};

/** Why the worker takes no task: `why` the call failed, and what that leaves open. */
const openToOthers = (why: string) => Option.some(`${why}, so other processes of its user could read its environment and memory, its session among them`);

/**
 * Makes this process unreadable to the other processes of its user, as the first thing a worker does (see the top of this
 * file). None once it is, or on a system other than Linux, where it does nothing; on Linux, why it could not be made so,
 * in which case the worker takes no task.
 */
export const closeToOtherProcesses = (input: ClosedProcessInput): Option.Option<string> => {
  if (input.platform !== "linux") return Option.none();
  return Option.match(openPrctl(input.libraries), {
    onNone: () => openToOthers(`none of the C libraries ${input.libraries.join(", ")} loads to call prctl(PR_SET_DUMPABLE, 0) with`),
    onSome: (prctl) => {
      const set = prctl(PR_SET_DUMPABLE, 0);
      if (set !== 0) return openToOthers(`prctl(PR_SET_DUMPABLE, 0) failed, returning ${set}`);
      const dumpable = prctl(PR_GET_DUMPABLE, 0);
      return dumpable === 0 ? Option.none() : openToOthers(`prctl(PR_GET_DUMPABLE) answers ${dumpable} after prctl(PR_SET_DUMPABLE, 0)`);
    },
  });
};
