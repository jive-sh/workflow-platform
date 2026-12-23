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
Each update replaces the snapshot and keeps the reader’s filters. Omitting the snapshot clears the measurements.
Select a running or queued count to open the task list. A partial list shows how many tasks it covers.

The whole workflow figure uses completed tasks. Each card uses completions at its step. Arrows show queue waits.
The Usage tab separates dollar charges by provider and model, and percentages by subscription and quota window.
Configured models without measurements are labelled separately.

Use `onSelect` for inspection or child workflow navigation and `onComment` for comment buttons.
Both receive the workflow ID, a stable [element key](./element-keys.ts) and the displayed label.
Call `view.setCommentCounts(counts)` to refresh counts. For a key that stays visible while data loads,
mount `mountActivityLegend({ element })` in a separate container and pass `showLegend: false` to the diagram.
Call `destroy()` on each view when removing it.

## Live inspection

A browser view of one workflow, read live from the workforce's queries:

- **Its description** at the top, above the trail and the diagram: the drawn workflow's `graph.description` (its
  diagram's process documentation) as plain text, hidden when it has none (`description.ts`, 2.1.0). A host that shows
  the description on its own page passes `showDescription: false`, and the view leaves it out (2.2.0).

- **The diagram:** the workflow's BPMN, or with none given, one written from its registered graph (`bpmnOfGraph`:
  each step named by its id in words, `verifyCase` as "Verify case", and each decision by its step's name with "?"),
  laid out top to bottom when the view opens and drawn like a UML activity
  diagram. Steps are rounded boxes. An agent step shows its installed generative model resources as overlapping
  cards, with the first choice in front on the left. A proposed version uses the names in its resource declarations. Hover over the cards or open the step to read the full priority
  order. A step waiting for model capacity shows **Blocked** alongside its selected figure. Open the step for the reason.
  A decision is a plain diamond with its question beside it and the end-state names on its lines; a merge is a plain diamond. It fills the width of the canvas's
  parent, never smaller than a scale its names and badges can be read at (0.85), nor larger than 1.25; the canvas
  takes the height that needs, and a diagram too wide at 0.85 is wider than its parent, for the parent to scroll. The
  frame holds every badge as well as the drawing. An event's name goes beside its circle on a side no line crosses
  (right, else left, else below or above), and an end state's badge follows its name. Live diagrams reserve room beside steps and end states. If a figure
  would cover a line, label or another badge, it moves to the nearest clear spot on its row.
- **On a touch screen** (the page's main pointer is coarse, or `touch: true`): the diagram fits the parent's width, or,
  when that would draw its names smaller than 0.75 of their size, opens at 0.75 on its first start event in a frame the
  parent's width and at most three quarters of the screen high. Two fingers pinch to zoom, up to six times the fitted scale, through the diagram's own
  zoom, so names stay sharp; once zoomed, one finger moves it; a double tap zooms in, or back out when zoomed; and
  **Fit** goes back to the whole diagram. At the fitted scale, one finger scrolls the page.
- **What the registered graph adds:** a line's limit (`limit` in `Workflow.make`) as a second line under its name,
  "(at most 2 times)"; and for each change event that resumes an end state, its circle beside that end state with a
  dashed arrow from the end state to it, so a parked end state shows what moves it on. The dashed arrow carries no
  tasks and opens no panel.
- **Sub-workflows in place:** clicking a sub-workflow step, or its badge, draws the workflow it runs in the same view,
  with its own metric, pie and panels, under a trail ("Back to Skill refinement", "Skill refinement › Draft") whose
  buttons go back. It draws that workflow's BPMN from `subWorkflowBpmn`, or one written from its graph when none is
  given there, and `view.summary` names each drawn that way. A pie slice always opens its step's panel.
- **A version that isn't running** (`graphs` instead of `client` and `queries`), such as a proposal: each workflow's
  graph by name, drawn the same way, with no figures or pie, and panels describing each step from its graph.
- **Current against proposed** (`compare`): `graphDifferences({ current, proposed })` compares two versions by element
  key, and the view marks the differences on the side it draws, each by a tag in words and an outline of its own:
  - **NEW** (proposed side): a thick dashed outline;
  - **REMOVED** (current side): a dotted outline and, on a step, its name struck through;
  - **CHANGED** (both sides): a thick solid outline, and the tapped element's panel says what changed ("New end states:
    "failed".").
- **Comments** (`comments`): tapping any element (a step, a decision, a line, an end state, a start event) calls
  `onOpen({ workflow, key, label })`, and each commented element shows a speech bubble with its count
  (`view.setCommentCounts` updates them). A sub-workflow step, which a tap opens, always shows its bubble, "+" at
  zero, and the bubble opens its comments.
- **Element keys** (`elementKeyOf`): every element is named from the graph, never from the diagram: `step:<step id>`,
  `decision:<step id>`, `end:<end state>`, `event:<event id>` and `line:<line id>`. A drawn line carrying several of the
  workflow's lines takes the first of them in graph order; a merge has no key. So a key is the same in every version of
  a workflow, and whether its diagram came from a package or from `bpmnOfGraph`; comments are stored under these keys.
- **A metric on every box and queue,** picked in a dropdown:
  - **Tasks** (the default): the tasks running in each step ("3 running"), queued in front of it ("2 queued"), and
    ended at each end state (the number alone).
  - **Time:** each step's median time per task, and how long each queue's tasks have waited (median and longest).
  - **Tokens** and **Cost:** each step's totals, on agent steps and on sub-workflow steps whose workflow has agent
    steps. Code steps and queues get no badge.
- **A pie** splitting the metric across the steps: at most six slices plus "other steps". Each slice is named with
  its value in words, and every slice is listed with its share. Clicking a slice opens its step's panel.
- **A panel** for the clicked step, line or badge:
  - **Step:** its tasks (oldest first, with each task's latest note), what it can access, its stats, and its latest
    finished runs. Each run has its end state, agent, tokens, cost and a link to each transcript. A sub-workflow step
    lists the runs of the agent steps inside its workflow.
  - **Line:** its queue, in the order the step takes it, and which of the workflow's lines it carries.

Every figure is in words with its unit, so nothing is told apart by colour alone.

## Using it

```sh
bun add bpmn-js bpmn-moddle diagram-js elkjs tiny-svg
```

These are optional peer dependencies of `@jive-sh/workflow-platform`; an app that only runs workflows doesn't need
them. Load bpmn-js's `dist/assets/diagram-js.css` and `dist/assets/bpmn-js.css`, and this folder's `dashboard.css`.

```ts
import { ConvexClient } from "convex/browser"
import { mountWorkflowView } from "@jive-sh/workflow-platform/dashboard/index.js"
import { api } from "../convex/_generated/api"

const view = await mountWorkflowView({
  client: new ConvexClient(convexUrl),
  queries: api.workforce, // the workforce functions the app exports
  workflow: "matchAFunction",
  bpmn: matchAFunctionBpmn, // the workflow package's .bpmn; leave it out to draw the registered graph
  subWorkflowBpmn: { decompile: decompileBpmn }, // the .bpmn of each workflow its sub-workflow steps run, by name
  elements: { canvas, panel, picker, pie }, // the diagram's element (the view sizes it), a panel, a <select>, a pie box
  dark: true,
  taskName: (fields) => (typeof fields["address"] === "string" ? fields["address"] : undefined),
  fileHref: (file) => `/files/${file.ref}`, // where the page can open a stored file, such as a transcript
  serviceWords: { DecompRecords: "decomp-service records" }, // the organization's own services, in words
  comments: { counts: new Map([["step:decompile", 2]]), onOpen: ({ workflow, key, label }) => openComments(workflow, key, label) },
})

// A proposal beside it: its graphs, compared with the running version's.
const proposedView = await mountWorkflowView({
  graphs: { matchAFunction: proposedGraph },
  workflow: "matchAFunction",
  elements: proposedElements,
  dark: true,
  compare: { differences: graphDifferences({ current: runningGraph, proposed: proposedGraph }), side: "proposed" },
})
```

`view.summary` says what was drawn, including any workflow line the diagram has no path for and any sub-workflow it
was given no diagram of. `view.destroy()` stops
following the workflow's counts and removes the diagram.

The BPMN must carry the compiler's `jive:` attributes (`jive:export` on steps, `jive:kind`, `jive:end` on end
states, `jive:ends` on decisions). A workflow compiled by `jive-abstract-agentic-workflow` has them.

The pure parts are exported too: `annotateBpmnWithGraph` (run before `layOutBpmn`), `layOutBpmn`, `figuresOf`, `platformLinesByFlow`, `stepPanel`, `linePanel`,
`pieHtml`, `bpmnOfGraph`, `elementKeyOf`, `graphDifferences`, `differenceMark`, `pinchedScale` and the words helpers.
