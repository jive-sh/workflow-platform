import { Array as Arr, Option, Record } from "effect";
import type { ResourceDeclaration, WorkflowGraph } from "../graph";
import { modelGroupOf, resourcesOf } from "../graph-reads";
import type { InstalledWorkflow } from "./installed";
import { deviceResources, groupsOf, type ModelGroupDeclaration, type WorkerModelResources } from "./model-offers";

type Step = WorkflowGraph["steps"][number];

/** The resources a step's access lists. */
export const resourcesOfStep = (step: Step): ReadonlyArray<string> => resourcesOf(step);

/** What may be done with a declared resource. A declaration that says nothing permits nothing. */
export const permissionsOf = (declared: ResourceDeclaration): ReadonlyArray<string> => Option.getOrElse(Option.fromUndefinedOr(declared.permissions), () => []);

/** The models a step's agent may take one of: none for a step that names no group, or one its workflow doesn't declare. */
export const findGroup = (graph: WorkflowGraph, step: Step): Option.Option<ModelGroupDeclaration> => modelGroupOf(graph, step);

/** What the organization's installed workflows declare: their steps, the resources they depend on and the models they may use. */
export class WorkflowDeclarations {
  constructor(
    private readonly byName: ReadonlyMap<string, InstalledWorkflow>,
    /** The model resources each workflow's own workers provide, by the workflow's name. No connector is asked for these. */
    private readonly workerModelResources: WorkerModelResources,
  ) {}

  get names(): Iterable<string> {
    return this.byName.keys();
  }

  findInstalled(workflow: string): Option.Option<InstalledWorkflow> {
    return Option.fromUndefinedOr(this.byName.get(workflow));
  }

  findGraph(workflow: string): Option.Option<WorkflowGraph> {
    return Option.map(this.findInstalled(workflow), ({ definition }) => definition.graph);
  }

  /** Each resource a workflow depends on, by its name: nothing for a workflow that isn't installed. */
  resourcesOf(workflow: string): Readonly<Record<string, ResourceDeclaration>> {
    return Option.getOrElse(
      Option.flatMap(this.findGraph(workflow), (graph) => Option.fromUndefinedOr(graph.resources)),
      () => ({}),
    );
  }

  findResource(workflow: string, resource: string): Option.Option<ResourceDeclaration> {
    return Record.get(this.resourcesOf(workflow), resource);
  }

  findStep(workflow: string, step: string): Option.Option<Step> {
    return Option.flatMap(this.findGraph(workflow), ({ steps }) => Arr.findFirst(steps, ({ id }) => id === step));
  }

  /** The resources of a workflow's models that its own workers provide, of those its groups name. */
  workerResources(workflow: string): ReadonlyArray<string> {
    const named = new Set(
      Option.getOrElse(
        Option.map(this.findGraph(workflow), (graph) => Object.values(groupsOf(graph)).flatMap(({ choices }) => choices.map(({ resource }) => resource))),
        () => [],
      ),
    );
    return deviceResources(this.workerModelResources, workflow).filter((resource) => named.has(resource));
  }
}
