import type * as Ffi from "bun:ffi";
import { Option } from "effect";
import { LINUX_C_LIBRARIES, MACOS_C_LIBRARY } from "./c-libraries";

/**
 * THE CPU OF THE PROCESSES THIS WORKER STARTED AND THAT HAVE ENDED, as its system counts them: `getrusage(RUSAGE_CHILDREN)`
 * of the C library, the same call on Linux ([getrusage(2)](https://man7.org/linux/man-pages/man2/getrusage.2.html)) and
 * macOS. It counts the user and system CPU of every child that ended and was waited for, and of their descendants that
 * were waited for in turn; a process still running, or one nobody waited for, is not in it yet. Node's and Bun's
 * `process.resourceUsage()` give the process's own figure only (`RUSAGE_SELF`).
 *
 * The figure comes in microseconds (`struct timeval`), so no clock tick is involved, as it would be in `cutime` and
 * `cstime` of `/proc/self/stat` ([proc_pid_stat(5)](https://man7.org/linux/man-pages/man5/proc_pid_stat.5.html)).
 */

/**
 * The name of Bun's FFI module, built when the module is loaded so that no bundler finds it. Convex bundles worker.ts for
 * organizations whose workflow packages import it, and fails on a module its runtime lacks (`convex-bundle.test.ts`).
 */
const FFI_MODULE = ["bun", "ffi"].join(":");
/** `RUSAGE_CHILDREN` in Linux's `<sys/resource.h>` and in macOS's. */
const RUSAGE_CHILDREN = -1;
/**
 * `struct rusage` on 64-bit Linux and macOS, the only systems Bun ships for there: `ru_utime` and `ru_stime`, two
 * `struct timeval` of 16 bytes each, then 14 longs. A `timeval` is a 64-bit `tv_sec` and, at byte 8, `tv_usec`: a long on
 * Linux and a 32-bit int on macOS, below a million on both, so its low 32 bits are it on these little-endian machines.
 */
const RUSAGE_BYTES = 144;
const USER_TIME_AT = 0;
const SYSTEM_TIME_AT = 16;

/** The C libraries to try on a system; none on one that isn't Linux or macOS. */
const librariesOf = (platform: NodeJS.Platform): ReadonlyArray<string> => {
  if (platform === "linux") return LINUX_C_LIBRARIES;
  if (platform === "darwin") return [MACOS_C_LIBRARY];
  return [];
};

/** `getrusage` of the first of this system's C libraries that loads, filling a `struct rusage`; none where none loads. */
const openGetrusage = (): Option.Option<(usage: Uint8Array) => number> => {
  for (const path of librariesOf(process.platform)) {
    try {
      const load: (id: string) => typeof Ffi = import.meta.require;
      const { getrusage } = load(FFI_MODULE).dlopen(path, { getrusage: { args: ["i32", "ptr"], returns: "i32" } }).symbols;
      return Option.some((usage: Uint8Array) => getrusage(RUSAGE_CHILDREN, usage));
    } catch {
      // Not this machine's C library, or not Bun: the next one is tried.
    }
  }
  return Option.none();
};

/** `getrusage`, opened on the first call: a module that only bundles this one never runs it. */
let maybeOpened = Option.none<Option.Option<(usage: Uint8Array) => number>>();
const getrusageOnce = () => {
  if (Option.isSome(maybeOpened)) return maybeOpened.value;
  const maybeGetrusage = openGetrusage();
  maybeOpened = Option.some(maybeGetrusage);
  return maybeGetrusage;
};

const secondsOf = (view: DataView, at: number) => Number(view.getBigInt64(at, true)) + view.getInt32(at + 8, true) / 1_000_000;

/**
 * The CPU seconds of every process this one started that has ended and was waited for, since it started. None where the
 * system can't say: a system other than Linux and macOS, no C library that loads, or `getrusage` failing.
 */
export const finishedChildrenCpuSeconds = (): Option.Option<number> =>
  Option.flatMap(getrusageOnce(), (getrusage) => {
    const usage = new Uint8Array(RUSAGE_BYTES);
    if (getrusage(usage) !== 0) return Option.none();
    const view = new DataView(usage.buffer);
    return Option.some(secondsOf(view, USER_TIME_AT) + secondsOf(view, SYSTEM_TIME_AT));
  });
