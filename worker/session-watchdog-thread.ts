/**
 * THE END OF A WARM MACHINE'S SESSION, watched in a thread of its own (`session-watchdog.ts`). A warm machine has no
 * fixed lifetime, so what ends a machine that stops working is its session: once the session's deadline passes without
 * a renewal, this thread ends the whole worker process with exit code 1, whatever its step is doing on the main thread
 * (a timer there would wait for a step that blocks it). The machine's boot script then reports the exit, and its
 * connector removes it, with no permission of the launcher's needed: an uninstalled or rebound workflow's launcher has
 * none left.
 *
 * It ends the process with the C library's `_exit`, which ends every thread at once and is no signal: a worker that is
 * its container's first process (`exec bun …`, as `machineCommand` runs it) gets no signal it sends itself, since Linux
 * delivers a container's first process only the signals it handles (`pid_namespaces(7)`), and `process.exit` in a Bun
 * thread ends only the thread. Where no C library can be loaded, it kills its own process instead.
 *
 * Messages in: `deadline` (milliseconds since the epoch), each one replacing the one before.
 */
import { dlopen } from "bun:ffi";
import { Effect, Option, pipe, References } from "effect";
import { LINUX_C_LIBRARIES } from "./c-libraries";

export interface ToSessionWatchdog {
  readonly kind: "deadline";
  readonly at: number;
}

declare const self: { onmessage: (event: { readonly data: ToSessionWatchdog }) => void };

/** The exit code of a worker whose session ended without a renewal: the compute worker's code for "could not work". */
const ENDED_WITHOUT_RENEWAL = 1;
/** The longest a timer waits in one go; a later deadline is checked again then. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

const endProcess = (): never => {
  // On stderr, as before, and synchronously: the process ends next. A line that can't be written never stops that.
  try {
    Effect.runSync(
      pipe(
        Effect.logError("jive: this machine's session passed its deadline without a renewal, so its worker ends"),
        Effect.provideService(References.LogToStderr, true),
      ),
    );
  } catch {
    // The process ends without its last line.
  }
  for (const path of LINUX_C_LIBRARIES) {
    try {
      dlopen(path, { _exit: { args: ["i32"], returns: "void" } }).symbols._exit(ENDED_WITHOUT_RENEWAL);
    } catch {
      // Not this image's C library: the next one is tried.
    }
  }
  process.kill(process.pid, "SIGKILL");
  throw new Error("the process outlived its own end");
};

let maybeTimer = Option.none<ReturnType<typeof setTimeout>>();

const watch = (at: number) => {
  Option.map(maybeTimer, clearTimeout);
  const left = at - Date.now();
  maybeTimer = Option.some(left > LONGEST_TIMER_MS ? setTimeout(() => watch(at), LONGEST_TIMER_MS) : setTimeout(endProcess, Math.max(0, left)));
};

self.onmessage = (event) => watch(event.data.at);
