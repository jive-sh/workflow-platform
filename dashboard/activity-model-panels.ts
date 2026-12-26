import { Array as Arr, Option } from "effect";
import type { ActivityRuntime, ActivityWorkflow } from "../src/activity";
import { iconContent, type SymbolName } from "./activity-icons";
import { allowanceText, findModelGroup, modelReadouts } from "./activity-models";
import { connectorOf } from "./activity-usage-table";
import { escape } from "./panel";

interface ModelPanelsData {
  readonly workflow: Pick<ActivityWorkflow, "modelGroups" | "steps">;
  readonly maybeRuntime: Option.Option<Pick<ActivityRuntime, "modelGroups">>;
}

type Readout = ReturnType<typeof modelReadouts>[number];

const glyph = (symbol: SymbolName) => `<span class="glyph" aria-hidden="true" data-symbol="${symbol}">${iconContent(symbol)}</span>`;

const modelIdentity = ({ symbol, model }: Readout) =>
  `<div class="model-identity">${glyph(symbol)}
    <div><span class="model-name">${escape(model.name)}</span>
      <span class="model-connector">${escape(Option.getOrElse(connectorOf(model), () => "Connector unavailable"))}</span></div>
  </div>`;

const preference = (choice: Readout, index: number) =>
  `<li class="model-choice"${choice.active ? ' aria-current="true"' : ""}>
    <span class="model-rank">${index + 1}</span>
    ${modelIdentity(choice)}
    ${choice.active ? '<span class="model-active">Active</span>' : ""}
    <span class="model-allowance">${escape(allowanceText(choice.model))}</span>
  </li>`;

function groupPanel(group: Option.Option.Value<ReturnType<typeof findModelGroup>>, now: number) {
  const { kind, title, choices, active } = group;
  const readouts = modelReadouts({ group: title, choices, active, now });
  const maybeSelected = Arr.findFirst(readouts, (choice) => choice.active);
  const status = `<span class="model-status">${active._tag === "NoneEligible" ? "No eligible model" : "Active model unknown"}</span>`;
  const label = escape(title);
  const row = `<div class="model-group">
    <div><span class="group-kind">${kind === "agent" ? "Agent" : "Decision"} model group</span>
      <h3>${label}</h3>${Option.isSome(maybeSelected) ? "" : status}</div>
    <ol role="list" aria-label="${label} priority for new tasks">${readouts.map(preference).join("")}</ol>
  </div>`;
  return { row, label, kind, selection: Option.match(maybeSelected, { onNone: () => status, onSome: modelIdentity }) };
}

export function modelPanelsHtml({ workflow, maybeRuntime }: ModelPanelsData): string {
  const groups = new Map<string, ReturnType<typeof groupPanel>>();
  for (const id of Object.keys(Option.getOrElse(Option.fromUndefinedOr(workflow.modelGroups), () => ({})))) {
    const maybeGroup = findModelGroup({ id, workflow, maybeRuntime });
    if (Option.isSome(maybeGroup)) groups.set(id, groupPanel(maybeGroup.value, Date.now()));
  }
  if (!groups.size) return "";

  const assignments = workflow.steps.flatMap((step) => {
    if (step.kind !== "agent" && step.kind !== "decision") return [];
    const maybeGroup = Option.flatMap(Option.fromUndefinedOr(step.modelGroup), (id) => Option.fromUndefinedOr(groups.get(id)));
    if (Option.isNone(maybeGroup) || maybeGroup.value.kind !== step.kind) return [];
    const group = maybeGroup.value;
    return [
      `<li class="step-assignment">
      <div class="model-identity">${glyph(step.kind)}
        <div><span class="step-name">${escape(step.title)}</span>
          <span class="step-kind">${step.kind === "agent" ? "Agentic" : "Decision"}</span></div>
      </div>
      <span class="assigned-group">${group.label}</span>
      ${group.selection}
    </li>`,
    ];
  });

  return `<section aria-labelledby="groups-heading" id="model-groups">
    <header><h2 id="groups-heading">Model groups</h2><span>Subscription remaining</span></header>
    <div class="model-list">${Array.from(groups.values(), (group) => group.row).join("")}</div>
  </section>
  <section aria-labelledby="assignments-heading" id="step-assignments">
    <header><h2 id="assignments-heading">Step assignments</h2><span>Active model for new tasks</span></header>
    ${assignments.length ? `<ul class="model-list" role="list">${assignments.join("")}</ul>` : "No steps assigned"}
  </section>`;
}
