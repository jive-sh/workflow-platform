import { Array as Arr, Option, Record } from "effect";
import type { ActivityHours, ActivityRuntime, ActivityWindow } from "../src/activity";

type Visit = { kind: "step" | "edge"; id: string };
type Place = Visit | { kind: "end"; id: string } | { kind: "finished" };

interface Selection<P extends Place> {
  readonly runtime: ActivityRuntime;
  readonly hours: ActivityHours;
  readonly place: P;
}

const isCount = (count: number): boolean => Number.isSafeInteger(count) && count >= 0;
/** How many runs finished the workflow in a window, where that is known. */
const totalOf = (runtime: ActivityRuntime, hours: ActivityHours): Option.Option<number> =>
  Option.filter(Option.fromNullishOr(runtime.workflow.windows[hours].completed), isCount);
/** How many of them came through a place. */
const throughOf = (window: ActivityWindow): Option.Option<number> => Option.filter(Option.fromNullishOr(window.finishedThrough), isCount);

/** A place's window when it is known how many finished runs came through. Older snapshots can have local metrics without that. */
export function findFinishedWindow({ runtime, hours, place }: Selection<Visit>): Option.Option<ActivityWindow> {
  const maybePlace = Record.get(place.kind === "step" ? runtime.steps : runtime.edges, place.id);
  const maybeWindow = Option.flatMap(
    Option.flatMap(maybePlace, ({ windows }) => Option.fromUndefinedOr(windows)),
    (windows) => Option.fromUndefinedOr(windows[hours]),
  );
  return Option.filter(maybeWindow, (window) => Option.exists(totalOf(runtime, hours), (total) => Option.exists(throughOf(window), (count) => count <= total)));
}

const at = <Item>(items: readonly Item[], index: number): Item => Option.getOrThrow(Arr.get(items, index));

/** Round a complete breakdown together. Equal remainders follow the order of the ends. */
function share(counts: readonly number[], index: number, total: number, suffix = "") {
  const count = at(counts, index) + suffix;
  if (!total) return count + " · —";
  // Increase precision only when a small nonzero share could disappear.
  const smallest = counts.reduce((min, n) => (n > 0 ? Math.min(min, n) : min), total);
  const scale = 10 ** Math.max(1, Math.ceil(Math.log10(total / smallest)) - 2);
  const units = 100 * scale;
  const parts = counts.map((n, i) => ({
    index: i,
    whole: Math.floor((n * units) / total),
    remainder: (n * units) % total,
  }));
  const left = units - parts.reduce((sum, part) => sum + part.whole, 0);
  const part = at(parts, index);
  const rank = parts.filter((other) => other.remainder > part.remainder || (other.remainder === part.remainder && other.index < index)).length;
  return count + " · " + (part.whole + (rank < left ? 1 : 0)) / scale + "%";
}

export function historicalCount({ runtime, hours, place }: Selection<Place>): string {
  const maybeTotal = totalOf(runtime, hours);
  if (Option.isNone(maybeTotal)) return "Unavailable";
  const total = maybeTotal.value;
  const ends = Object.entries(Option.getOrElse(Option.fromUndefinedOr(runtime.ends), () => ({})));
  if (place.kind === "finished") {
    return ends.length > 0 ? "Unavailable" : share([total], 0, total);
  }
  if (place.kind === "end") {
    const index = ends.findIndex(([id]) => id === place.id);
    const maybeCounts = Option.all(ends.map(([, end]) => Option.filter(Option.fromNullishOr(end.windows[hours].completed), isCount)));
    return Option.match(
      Option.filter(maybeCounts, (counts) => index >= 0 && counts.reduce((sum, n) => sum + n, 0) === total),
      {
        onNone: () => "Unavailable",
        onSome: (counts) => share(counts, index, total),
      },
    );
  }
  // Visits overlap. The complement is the finished runs that never visited this one place.
  return Option.match(Option.flatMap(findFinishedWindow({ runtime, hours, place }), throughOf), {
    onNone: () => "Unavailable",
    onSome: (count) => share([count, total - count], 0, total, place.kind === "step" ? " ran" : ""),
  });
}
