import { Option } from "effect";
import type { ActivityRuntime, ActivityWorkflow } from "../src/activity";
import type { ActivityData, ActivityOptions, ActivitySelection } from "./activity";
import type { ComparedSide, Differences } from "./compare";

/** What a host gave a diagram, complete: each thing it may leave out is an Option, or what stands for it. */
export interface ReadData {
  readonly workflow: ActivityWorkflow;
  readonly maybeRuntime: Option.Option<ActivityRuntime>;
  /** The host's colour scheme. None follows the device. */
  readonly maybeDark: Option.Option<boolean>;
  readonly showsLegend: boolean;
  readonly maybeOnSelect: Option.Option<(selection: ActivitySelection) => void>;
  readonly maybeOnComment: Option.Option<(selection: ActivitySelection) => void>;
  readonly commentCounts: ReadonlyMap<string, number>;
  readonly differences: ReadonlyMap<string, "new" | "removed" | "changed">;
  readonly maybeCompare: Option.Option<{ readonly differences: Differences; readonly side: ComparedSide }>;
}

export const readData = (data: ActivityData): ReadData => ({
  workflow: data.workflow,
  maybeRuntime: Option.fromUndefinedOr(data.runtime),
  maybeDark: Option.fromUndefinedOr(data.dark),
  showsLegend: !Option.contains(Option.fromUndefinedOr(data.showLegend), false),
  maybeOnSelect: Option.fromUndefinedOr(data.onSelect),
  maybeOnComment: Option.fromUndefinedOr(data.onComment),
  commentCounts: Option.getOrElse(Option.fromUndefinedOr(data.commentCounts), () => new Map()),
  differences: Option.getOrElse(Option.fromUndefinedOr(data.differences), () => new Map()),
  maybeCompare: Option.fromUndefinedOr(data.compare),
});

/** Asks a host for the part of a page's height that shows. None when it can't say. */
export type VisibleRange = (viewportHeight: number) => Promise<Option.Option<{ readonly top: number; readonly bottom: number }>>;

export const readVisibleRange = (options: Pick<ActivityOptions, "getVisibleRange">): Option.Option<VisibleRange> =>
  Option.map(
    Option.fromUndefinedOr(options.getVisibleRange),
    (getVisibleRange): VisibleRange =>
      (height) =>
        getVisibleRange(height).then(Option.fromNullishOr, () => Option.none()),
  );
