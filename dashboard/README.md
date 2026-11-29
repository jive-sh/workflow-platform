# The workflow views

A browser view of one workflow, read live from the workforce's queries:

- **The diagram:** the workflow's BPMN, laid out top to bottom when the view opens and drawn like a UML activity
  diagram. Steps are rounded boxes, and an agent step has a robot. A decision is a plain diamond with its question
  beside it and the end-state names on its lines; a merge is a plain diamond. It fills the width of the canvas's
  parent, never smaller than a scale its names and badges can be read at (0.85), nor larger than 1.25; the canvas
  takes the height that needs, and a diagram too wide at 0.85 is wider than its parent, for the parent to scroll.
- **A metric on every box and queue,** picked in a dropdown:
  - **Tasks** (the default): the tasks in each step, queued in front of it, and ended at each end state.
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
  bpmn: matchAFunctionBpmn, // the workflow package's .bpmn
  elements: { canvas, panel, picker, pie }, // the diagram's element (the view sizes it), a panel, a <select>, a pie box
  dark: true,
  taskName: (fields) => (typeof fields["address"] === "string" ? fields["address"] : undefined),
  fileHref: (file) => `/files/${file.ref}`, // where the page can open a stored file, such as a transcript
  serviceWords: { DecompRecords: "decomp-service records" }, // the organization's own services, in words
})
```

`view.summary` says what was drawn, including any workflow line the diagram has no path for. `view.destroy()` stops
following the workflow's counts and removes the diagram.

The BPMN must carry the compiler's `jive:` attributes (`jive:export` on steps, `jive:kind`, `jive:end` on end
states, `jive:ends` on decisions). A workflow compiled by `jive-abstract-agentic-workflow` has them.

The pure parts are exported too: `layOutBpmn`, `figuresOf`, `platformLinesByFlow`, `stepPanel`, `linePanel`,
`pieHtml` and the words helpers.
