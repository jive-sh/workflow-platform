import type { ActivityRuntime, ActivityWorkflow } from "../src/activity"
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
  /** Let a native host expand and restore the WebView that contains this diagram. */
  readonly onFullscreenChange?: (expanded: boolean) => Promise<void>
}

export interface ActivityView {
  readonly scroller: HTMLElement
  /** A host Back action can dismiss the expanded diagram. */
  exitFullscreen(): void
  setCommentCounts(counts: ReadonlyMap<string, number>): void
  /** Replace the definition and its snapshot together, keeping the reader's controls. */
  update(data: ActivityData): void
  destroy(): void
}

/** Mount one independent activity diagram in a dedicated container. */
export const mountActivity = ({ element, panGroup, getVisibleRange, onFullscreenChange, ...data }: ActivityOptions): ActivityView => {
  const host = document.createElement("div")
  element.replaceChildren(host)
  return renderActivity({ host, data, panGroup, getVisibleRange, onFullscreenChange })
}
