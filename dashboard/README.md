# The workflow views

## Activity diagram

Use [`mountActivity`](./activity.ts) to show a workflow, its current queues and the time or model usage of completed tasks.
Install the `elkjs` peer dependency. The diagram includes its own styles and follows the device colour scheme unless
you pass `theme: "dark"` or `theme: "light"`.

```ts
import { ACTIVITY_DEFAULTS, ACTIVITY_VIEW_DEFAULTS, mountActivity } from "@jive-sh/workflow-platform/dashboard/activity.ts"
import type { ActivityRuntime, ActivityWorkflow } from "@jive-sh/workflow-platform"
import { Option } from "effect"

function showWorkflow(element: HTMLElement, workflow: ActivityWorkflow) {
  const view = mountActivity({ ...ACTIVITY_VIEW_DEFAULTS, element, workflow })
  return {
    refresh(runtime: ActivityRuntime) {
      view.update({ ...ACTIVITY_DEFAULTS, workflow, maybeRuntime: Option.some(runtime) })
    },
    destroy: view.destroy,
  }
}
```

The host supplies the [definition and measurements](../src/activity.ts). Use [`activityOfGraph`](../src/activity-graph.ts)
to convert a registered graph and [`finishedActivityRuntime(history, { localCounts: "available" })`](../src/activity-runtime.ts)
to summarize task history for the diagram. `activityRuntime(history)` keeps statistics by step completion time
for other consumers. Without `finishedThrough`, the diagram still shows live counts but marks the affected
Finished counts and metrics as unavailable.
A host reading an organization's workflow gives `maybeReadFinished`, a function that reads `activityFinished` once, and
follows only `activityNow`. The diagram then reads the finished figures itself while its Finished view shows: when it
opens, and at each five-minute mark while the page can be seen. See [A workflow page's reads](../README.md#a-workflow-pages-reads).
Each update to the same workflow changes the readings on the cards already shown. It keeps the reader’s filters, zoom,
position, highlighted path and focus. An open tooltip or task list stays open with the new readings.
An update replaces everything the diagram shows, so give it the comment counts, callbacks and theme each time. One without
a snapshot clears the measurements.

Drag the canvas in any direction, even past the edges of the diagram. Scroll or pinch to zoom from 20% to 400%
around the pointer or the midpoint between your fingers. Select the filled circle to center the next start
in the visible part of the canvas, or the ringed circle to center the next end. Each button cycles through
its symbols in workflow order and keeps the current zoom. Select the zoom percentage to return to the first start at 100%.
The diagram opens there too, with the start centered unless that would cut off the first step's card. A card that fits
moves just inside the canvas, and one wider than the canvas opens at its left edge, so you drag it to the left to read the rest.
With the canvas focused, use the arrow keys to pan, `+` and `-` to zoom, and `Home` or `0` to reset.
If a native page scrolls around a WebView, pass `maybeGetVisibleRange` to `mountActivity` so the buttons center
their targets in the part of the WebView that the page shows.

Hover over an icon to preview its tooltip, or select the icon to keep the tooltip open. It belongs to the diagram, so it pans
and zooms with its icon. For icons other than models, the canvas moves just far enough to show a clipped tooltip. Select the icon again,
tap elsewhere or press `Escape` to close it.

Select **Key** to open a scrollable legend over the diagram. The canvas stays in place.
Select **Key** again, tap outside it or press `Escape` to close the legend.

Select **Expand workflow** to fill the screen with the canvas. Your zoom and highlighted path stay in place.
Select **Exit fullscreen** at the top right to return to the page. Nothing else leaves fullscreen. `Escape` closes
the key, tooltip or task list that is open.

In fullscreen the browser hides the rest of the page. To show comments or other controls over the diagram, put them in
an element of your own and pass it to `mountActivity` as `maybeOverlay`. It appears only in fullscreen, and its children
set their own position, such as `position: fixed`. If you replace an expanded diagram with another one, pass
`fullscreen: true` to start the new one expanded.

For a native app, pass `maybeOnFullscreenChange` to `mountActivity` to resize the same WebView when the diagram
opens or closes fullscreen. Call `view.dismiss()` from the device’s Back button to close what is open over the diagram.

To link two diagrams, pass the same `maybePanGroup: Option.some(group)`, one `new Set()`, to both calls to `mountActivity`. Panning
moves both diagrams by the same distance on screen. Zoom, start and end navigation, and reset affect only the current diagram.

Each label on the lower edge of a task names an outcome. Follow its point to the queue with the same name
or to an end state. The card widens to fit every outcome, and long labels wrap. Select a label on the card
or its path to inspect the same route. Workflow inputs have their own names, such as **Manual trigger**.

Hover over a line or focus its label to trace a route. Click or tap the line or its label to keep the route
highlighted. Select another path to move the highlight, or tap empty space on the canvas to clear it.
A semicircle marks paths that cross without connecting.
Where several paths lead to the same task or end, each enters a separate peak on a merge. A task follows
any one of those paths and continues from the bottom point without waiting for the others.

**In progress** opens by default. The header shows how many tasks are waiting and running across the workflow.
Each queue label shows how many tasks are waiting, including retries. Each step shows the tasks running there.
Select a count to open its task list. A partial list shows how many tasks it covers.

**Finished** shows tasks that finished the workflow in the last hour, 24 hours or 7 days. Each queue, step and
end state shows how many of those tasks reached it and their percentage of the total. A task that retried a step
counts once there. A dash means no tasks finished. Unavailable means the snapshot lacks the necessary history. A task
that finished without any run, such as one withdrawn while it waited, counts as finished and changes no step or queue.

Only **Finished** shows metrics and time controls. Switching views keeps your selections. Each step’s upper-right
badge shows the count and share (for example, **12 ran · 30%**) above the selected metric. Choose **Average**
for the arithmetic mean, **p50** for the median, or **p90** or **p99** for a higher percentile. Older snapshots
without a mean show **Average: Unavailable**.

The workflow, steps and queue waits in **Time** all use tasks that finished in the selected period.
Their earlier visits count even if they happened before that period.
The Usage tab separates dollar charges by provider and model, and percentages by subscription and quota window.
Configured models without measurements are labelled separately.

Use `maybeOnSelect` for inspection or child workflow navigation and `maybeOnComment` for comment buttons.
Both receive the workflow ID, a stable [element key](./element-keys.ts) and the displayed label.
Call `view.setCommentCounts(counts)` to refresh counts. For a key that stays visible while data loads,
mount `mountActivityLegend({ element, theme: "device" })` in a separate container and pass `showLegend: false` to the diagram.
Call `destroy()` on each view when removing it.

### Model groups and step assignments

The gray label above the model icons names the group. Icons overlap down the left edge of a task in priority order,
first choice at the top. A larger icon with a dot at the upper right marks the active choice for new tasks.
If the workflow reports no active choice, all icons stay the same size. Hover over an icon or use **Tab** to bring it forward without changing
the order or the active choice. Click or tap an icon to keep its tooltip open. Select another icon to switch
subscriptions, or tap the same icon again or press **Escape** to close the tooltip.

Inspecting a model keeps the diagram still. The tooltip opens beside the icons, or above or below them when space
is tight. Above or below, it stays on its side while all its lines fit there. Otherwise it takes the side with more room
and scrolls. When the canvas changes size, for example in fullscreen, it takes the room the canvas now has.
It shows the model count and the selected model’s subscription. Each limit has its own line.
The fill and percentage show how much of the limit the subscription has used. For a fixed window with a known
reset time, a marker shows how much time has elapsed. For example, **Now: day 4 of 7** marks the fourth day of
a weekly window. The reset time appears below the line in local time.

When the workflow declares [model groups](../src/activity.ts), two read-only sections appear below the diagram.
**Model groups** lists each model and connector in priority order. **Active** marks the choice for new tasks.
**Step assignments** shows each agent or decision step, its group and the active model and connector.
These choices stay current even in **Finished**. Inspect a run to see which model it used.

Pass the authorized group readings in the snapshot's `modelGroups` when calling `view.update`.
Give each binding its public `maybePlan`, such as **Claude Max**, and each window its `resetsAt` in Unix milliseconds
when the provider supplies them. Without a plan, the tooltip shows the connector’s name. Two accounts on the same plan
show both names. A missing reading appears as **Unknown**. If the reset time is missing, the tooltip says
**Reset time unknown**. After a reset, usage stays **Unknown** until the next report.

Below the diagram, each subscription window shows the percentage remaining. **0%** means exhausted, **Unavailable** means the
reading is missing and **Subscription windows unsupported** means the connector does not report windows.
**No eligible model** means no choice can take new tasks. **Active model unknown** means the current choice
was not reported.

## Live inspection

Use [`mountWorkflowInspection`](./live.ts) to inspect a registered graph alongside the activity diagram.
Give it a panel, a `<select>` for the metric and a container for the pie chart. Pass the same graph to
[`activityOfGraph`](../src/activity-graph.ts) so selections and queries use the original workflow, step and line IDs.

```ts
import { activityOfGraph } from "@jive-sh/workflow-platform"
import { ACTIVITY_VIEW_DEFAULTS, INSPECTION_DEFAULTS, mountActivity, mountWorkflowInspection } from "@jive-sh/workflow-platform/dashboard/index.ts"
import "@jive-sh/workflow-platform/dashboard/dashboard.css"
import { Option } from "effect"

const inspection = mountWorkflowInspection({
  ...INSPECTION_DEFAULTS,
  graph,
  maybeLive: Option.some({ client, queries: api.workforce }),
  elements: { panel, picker, pie },
  findFileHref: file => Option.some("/files/" + encodeURIComponent(file.ref)),
})
const diagram = mountActivity({
  ...ACTIVITY_VIEW_DEFAULTS,
  element,
  workflow: activityOfGraph(graph),
  maybeOnSelect: Option.some(inspection.select),
})
```

The pie shows the current tasks in each step or the total time, tokens or cost across all runs. Choose a slice
to inspect that step. Changes to the workforce’s counts refresh the chart and the open panel. A step with more runs
than one read of `stepStats` counts is shown over its newest runs: the pie names it under the chart, and its panel
says how far back its stats go.

- Select a step to see its tasks, notes, access, model priority, statistics and latest finished runs. A step with
  tasks moved to it by hand also says how many, and lists every task waiting for it in the order it takes them.
  A child workflow step includes the runs of its agent steps. Supply `findFileHref` to link to transcripts,
  `findTaskName` to label tasks from their fields and `serviceWords` to label custom services.
- For a step in a model group, model priority names each choice's account as the diagram's model box does, such as
  **claude-opus-5-5 via First account**, when you supply `findDiagramReadings`: a function that returns the readings
  the diagram beside the panel shows, the `maybeRuntime` you last gave it. Without it, or where the readings show no
  account for a choice, the panel names the model alone. The panel reads nothing more for it.
- Select a line to see its endpoints, guard, limit and the tasks waiting on that line, oldest first.
- The panel names each outcome by the label on its line, as the diagram does. It uses the end state's id only when
  no line leaves that end state.
- Leave `maybeLive` at its default to inspect a definition without live data. The panel describes the
  selected step or line and the metric controls stay hidden. To compare versions, pass the same
  `maybeCompare` to both mounts, an `Option` of an object with `differences: graphDifferences({ current, proposed })` and
  `side: "current"` or `side: "proposed"`.

The host controls comments and child workflow navigation. It can call `inspection.select(selection)` inside
its own handler. When switching graphs or leaving the page, call `inspection.destroy()` and `diagram.destroy()`.
The host retains ownership of the Convex client.

## Upgrading to 3.0

Use `mountActivity` for the diagram and mount inspection separately where needed. The dashboard reads the
compiled graph directly. Workflow packages can still define workflows in BPMN and compile them as before.
