# The workflow views

## Activity diagram

Use [`mountActivity`](./activity.ts) to show a workflow, its current queues and the time or model usage of completed tasks.
Install the `elkjs` peer dependency. The diagram includes its own styles and follows the device colour scheme unless
you pass `dark: true` or `dark: false`.

```ts
import { mountActivity } from "@jive-sh/workflow-platform/dashboard/activity.ts"
import type { ActivityRuntime, ActivityWorkflow } from "@jive-sh/workflow-platform"

function showWorkflow(element: HTMLElement, workflow: ActivityWorkflow) {
  const view = mountActivity({ element, workflow })
  return {
    refresh(runtime: ActivityRuntime) {
      view.update({ workflow, runtime })
    },
    destroy: view.destroy,
  }
}
```

The host supplies the [definition and measurements](../src/activity.ts). Use [`activityOfGraph`](../src/activity-graph.ts)
to convert a registered graph and [`activityRuntime`](../src/activity-runtime.ts) to summarize task history.
Each update to the same workflow replaces the snapshot and keeps the reader’s filters, zoom and position on the canvas.
Omitting the snapshot clears the measurements.

Drag the canvas in any direction, even past the edges of the diagram. Scroll or pinch to zoom from 20% to 400%
around the pointer or the midpoint between your fingers. Select the percentage button to return to the start at
100% zoom. With the canvas focused, use the arrow keys to pan, `+` and `-` to zoom, and `Home` or `0` to reset.

To link two diagrams, pass the same `panGroup: new Set()` instance to both calls to `mountActivity`. Panning
moves both diagrams by the same distance on screen. Zoom and reset affect only the current diagram.

Hover over an arrow or focus its label to trace a route. A small semicircle marks paths that cross without connecting.
A diamond marks a decision. Where several routes lead to the same step or end state, each arrow meets its own
peak on a merge. One arrow leads from the bottom point to the destination. A task can take any one of these
routes without waiting for the others.

Select a running or waiting count to open the task list. A partial list shows how many tasks it covers.
**Waiting now** counts tasks currently on each arrow into a step. **Arrivals** counts tasks that entered during
the selected period. In the Time view, the number beside the count shows the selected waiting time statistic.

The whole workflow figure uses completed tasks. The pill on each card’s lower-right border shows the selected
metric for tasks that finished that step.
The Usage tab separates dollar charges by provider and model, and percentages by subscription and quota window.
Configured models without measurements are labelled separately.

Use `onSelect` for inspection or child workflow navigation and `onComment` for comment buttons.
Both receive the workflow ID, a stable [element key](./element-keys.ts) and the displayed label.
Call `view.setCommentCounts(counts)` to refresh counts. For a key that stays visible while data loads,
mount `mountActivityLegend({ element })` in a separate container and pass `showLegend: false` to the diagram.
Call `destroy()` on each view when removing it.

## Live inspection

Use [`mountWorkflowInspection`](./live.ts) to inspect a registered graph alongside the activity diagram.
Give it a panel, a `<select>` for the metric and a container for the pie chart. Pass the same graph to
[`activityOfGraph`](../src/activity-graph.ts) so selections and queries use the original workflow, step and line IDs.

```ts
import { activityOfGraph } from "@jive-sh/workflow-platform"
import { mountActivity, mountWorkflowInspection } from "@jive-sh/workflow-platform/dashboard/index.ts"
import "@jive-sh/workflow-platform/dashboard/dashboard.css"

const inspection = mountWorkflowInspection({
  graph,
  client,
  queries: api.workforce,
  elements: { panel, picker, pie },
  fileHref: file => "/files/" + encodeURIComponent(file.ref),
})
const diagram = mountActivity({
  element,
  workflow: activityOfGraph(graph),
  onSelect: inspection.select,
})
```

The pie shows the current tasks in each step or the total time, tokens or cost across all runs. Choose a slice
to inspect that step. Changes to the workforce’s counts refresh the chart and the open panel.

- Select a step to see its tasks, notes, access, model priority, statistics and latest finished runs.
  A child workflow step includes the runs of its agent steps. Supply `fileHref` to link to transcripts,
  `taskName` to label tasks from their fields and `serviceWords` to label custom services.
- Select a line to see its endpoints, guard, limit and the tasks waiting on that line, oldest first.
- Omit both `client` and `queries` to inspect a definition without live data. The panel describes the
  selected step or line and the metric controls stay hidden. To compare versions, pass the same
  `compare` object to both mounts, with `differences: graphDifferences({ current, proposed })` and
  `side: "current"` or `side: "proposed"`.

The host controls comments and child workflow navigation. It can call `inspection.select(selection)` inside
its own handler. When switching graphs or leaving the page, call `inspection.destroy()` and `diagram.destroy()`.
The host retains ownership of the Convex client.

## Upgrading to 3.0

Use `mountActivity` for the diagram and mount inspection separately where needed. The dashboard reads the
compiled graph directly. Workflow packages can still define workflows in BPMN and compile them as before.
