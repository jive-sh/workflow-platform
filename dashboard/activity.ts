import { Option } from "effect";
import type { ActivityFinished, ActivityRuntime, ActivityWorkflow } from "../src/activity";
import type { Theme } from "./activity-legend";
import { renderActivity } from "./activity-view";
import type { ComparedSide, Differences } from "./compare";
import type { ElementKey } from "./element-keys";
import type { DiagramPanGroup } from "./linked-panning";
export { mountActivityLegend, type Theme } from "./activity-legend";

export interface ActivitySelection {
  readonly workflow: string;
  readonly key: ElementKey;
  readonly label: string;
}

/** The differences a compared version is drawn with, and which of the two it is. */
export interface Comparison {
  readonly differences: Differences;
  readonly side: ComparedSide;
}

/** What a diagram shows, after `...ACTIVITY_DEFAULTS`. */
export interface ActivityData {
  readonly workflow: ActivityWorkflow;
  /** What its tasks do and did. With none, the diagram shows the definition alone. */
  readonly maybeRuntime: Option.Option<ActivityRuntime>;
  readonly theme: Theme;
  readonly showLegend: boolean;
  readonly maybeOnSelect: Option.Option<(selection: ActivitySelection) => void>;
  /** Takes comments on an element. Without `maybeOnSelect` a press on the element calls it too. */
  readonly maybeOnComment: Option.Option<(selection: ActivitySelection) => void>;
  readonly commentCounts: ReadonlyMap<string, number>;
  readonly differences: ReadonlyMap<string, "new" | "removed" | "changed">;
  readonly maybeCompare: Option.Option<Comparison>;
  /**
   * Reads the workflow's finished figures once, with windows ending at `asOf` (the organization's `activityFinished`).
   * With it, the diagram reads them itself while it shows them, when they start to show and at each five-minute mark
   * while the page can be seen, and takes from `maybeRuntime` only the tasks running and waiting now, which the host
   * follows with `activityNow` and gives as `activityRuntimeOf({ asOf, now, maybeFinished: Option.none() })`.
   * Without it, `maybeRuntime` is shown whole, as the host reads it.
   */
  readonly maybeReadFinished: Option.Option<(asOf: number) => Promise<ActivityFinished>>;
}
/** A diagram of a definition alone, in the device's colours, that takes no selection and no comment. */
export const ACTIVITY_DEFAULTS = {
  maybeRuntime: Option.none(),
  theme: "device",
  showLegend: true,
  maybeOnSelect: Option.none(),
  maybeOnComment: Option.none(),
  commentCounts: new Map<string, number>(),
  differences: new Map<string, "new" | "removed" | "changed">(),
  maybeCompare: Option.none(),
  maybeReadFinished: Option.none(),
} as const;

/** Asks a host for the part of a page's height that shows, in CSS pixels; none when it can't say. */
export type VisibleRange = (viewportHeight: number) => Promise<Option.Option<{ readonly top: number; readonly bottom: number }>>;

/** What a diagram shows and where, after `...ACTIVITY_VIEW_DEFAULTS`. */
export interface ActivityOptions extends ActivityData {
  readonly element: HTMLElement;
  /** Share manual pans between comparisons. Zoom and layout stay local. */
  readonly maybePanGroup: Option.Option<DiagramPanGroup>;
  /** For a WebView in a scrolling page, which can't see for itself what of it shows. */
  readonly maybeGetVisibleRange: Option.Option<VisibleRange>;
  /** Start in fullscreen, for a diagram that replaces one the reader had expanded. */
  readonly fullscreen: boolean;
  /** The host's own element, shown over the diagram in fullscreen and hidden otherwise. Its children position themselves. */
  readonly maybeOverlay: Option.Option<HTMLElement>;
  /** Let a host follow the reader in and out of fullscreen. Destroying the diagram does not call it. */
  readonly maybeOnFullscreenChange: Option.Option<(expanded: boolean) => Promise<void>>;
}
/** A diagram on a page of its own: it pans alone, starts in the page and tells nobody of fullscreen. */
export const ACTIVITY_VIEW_DEFAULTS = {
  ...ACTIVITY_DEFAULTS,
  maybePanGroup: Option.none(),
  maybeGetVisibleRange: Option.none(),
  fullscreen: false,
  maybeOverlay: Option.none(),
  maybeOnFullscreenChange: Option.none(),
} as const;

export interface ActivityView {
  readonly scroller: HTMLElement;
  /** Close what is open over the diagram: the task list, else the key, else the tooltip. For a host's Back action. */
  dismiss(): void;
  setCommentCounts(counts: ReadonlyMap<string, number>): void;
  /** Replace all of what is shown, keeping the reader's controls. A snapshot belongs to the definition it comes with. */
  update(data: ActivityData): void;
  destroy(): void;
}

/** Mount one independent activity diagram in a dedicated container. */
export const mountActivity = (options: ActivityOptions): ActivityView => {
  const host = document.createElement("div");
  options.element.replaceChildren(host);
  return renderActivity({
    host,
    data: options,
    panGroup: Option.getOrElse(options.maybePanGroup, () => new Set()),
    // A host that fails to answer can't say either.
    maybeVisibleRange: Option.map(options.maybeGetVisibleRange, (getVisibleRange) => (height) => getVisibleRange(height).catch(() => Option.none())),
    startsFullscreen: options.fullscreen,
    maybeOverlay: options.maybeOverlay,
    maybeOnFullscreenChange: options.maybeOnFullscreenChange,
  });
};
