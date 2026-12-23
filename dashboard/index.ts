// The workflow views: a workflow's diagram in the activity-diagram look, with the selected metric (tasks, time, tokens or
// cost) on every step, queue and end state, a pie of that metric across its steps, and a panel for the clicked step or
// line with its tasks, access, stats and latest runs. Read live from the workforce's queries.
//
// In a browser app: `mountWorkflowView({ client, queries: api.workforce, workflow, bpmn, elements, dark })`, with
// bpmn-js's diagram-js.css and bpmn-js.css, and this folder's dashboard.css, loaded.
export { mountWorkflowView, type StepRunRow, type TaskRow, type TappedElement, type ViewElements, type WorkflowView, type WorkflowViewOptions, type WorkforceQueries } from "./live"
export { figuresOf, METRICS, type Badges, type FiguresInput, type Metric, type StepStatsResult, type Waits, type WorkflowCounts } from "./figures"
export { annotateBpmnWithGraph } from "./annotate"
export { layOutBpmn, type LaidOut } from "./layout"
export { linePanel, stepPanel, type PlaceTasks, type StepRun, type StepRuns, type StepStats } from "./panel"
export { pieHtml, topSlices, type PieSlice } from "./pie"
export { platformLinesByFlow, type DiagramShape, type PlatformLine } from "./places"
export { drawWorkflow, type DrawnWorkflow, type PanelSource } from "./view"
export { accessWords, dollars, duration, PLATFORM_SERVICE_WORDS, tokenWords, workflowWords } from "./words"
export { type ComparedSide, type Difference, differenceMark, type Differences, differenceWords, graphDifferences } from "./compare"
export { type ElementKey, elementKeyOf } from "./element-keys"
export { bpmnOfGraph } from "./graph-bpmn"
export { attachTouchZoom, pinchedScale, type TouchZoom, type ZoomableCanvas } from "./touch"
export { type DiagramPanGroup } from "./linked-panning"
export { mountActivity, mountActivityLegend, type ActivityOptions, type ActivityData, type ActivityView, type ActivitySelection } from "./activity"
