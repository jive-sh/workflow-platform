import { Option, Struct } from "effect"
import type { ActivityRuntime, ActivityWorkflow } from "../src/activity"
import { readVisibleRange } from "./activity-data"
import { renderActivity } from "./activity-view"
import type { ComparedSide, Differences } from "./compare"
import type { ElementKey } from "./element-keys"
import type { DiagramPanGroup } from "./linked-panning"
export { mountActivityLegend } from "./activity-legend"

export interface ActivitySelection {
  readonly workflow: string
  readonly key: ElementKey
  readonly label: string
}

export interface ActivityData {
  readonly workflow: ActivityWorkflow
  readonly runtime?: ActivityRuntime
  /** Omit to follow the device colour scheme. */
  readonly dark?: boolean
  readonly showLegend?: boolean
  readonly onSelect?: (selection: ActivitySelection) => void
  readonly onComment?: (selection: ActivitySelection) => void
  readonly commentCounts?: ReadonlyMap<string, number>
  readonly differences?: ReadonlyMap<string, "new" | "removed" | "changed">
  readonly compare?: { readonly differences: Differences; readonly side: ComparedSide }
}

export interface ActivityOptions extends ActivityData {
  readonly element: HTMLElement
  /** Share manual pans between comparisons. Zoom and layout stay local. */
  readonly panGroup?: DiagramPanGroup
  /** For a WebView in a scrolling page, return the visible part of its height in CSS pixels. */
  readonly getVisibleRange?: (viewportHeight: number) => Promise<{ readonly top: number; readonly bottom: number } | null>
  /** Start in fullscreen, for a diagram that replaces one the reader had expanded. */
  readonly fullscreen?: boolean
  /** The host's own element, shown over the diagram in fullscreen and hidden otherwise. Its children position themselves. */
  readonly overlay?: HTMLElement
  /** Let a host follow the reader in and out of fullscreen. Destroying the diagram does not call it. */
  readonly onFullscreenChange?: (expanded: boolean) => Promise<void>
}

export interface ActivityView {
  readonly scroller: HTMLElement
  /** Close what is open over the diagram: the task list, else the key, else the tooltip. For a host's Back action. */
  dismiss(): void
  setCommentCounts(counts: ReadonlyMap<string, number>): void
  /** Replace the definition and its snapshot together, keeping the reader's controls. */
  update(data: ActivityData): void
  destroy(): void
}

/** Mount one independent activity diagram in a dedicated container. */
export const mountActivity = (options: ActivityOptions): ActivityView => {
  const host = document.createElement("div")
  options.element.replaceChildren(host)
  return renderActivity({
    host,
    data: Struct.omit(options, ["element", "panGroup", "getVisibleRange", "fullscreen", "overlay", "onFullscreenChange"]),
    panGroup: Option.getOrElse(Option.fromUndefinedOr(options.panGroup), () => new Set()),
    maybeVisibleRange: readVisibleRange(options),
    startsFullscreen: Option.contains(Option.fromUndefinedOr(options.fullscreen), true),
    maybeOverlay: Option.fromUndefinedOr(options.overlay),
    maybeOnFullscreenChange: Option.fromUndefinedOr(options.onFullscreenChange),
  })
}
