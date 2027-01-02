/**
 * Pure, import-free contract types and constructors for organization-declared Runner Groups with compile-time literal
 * container image checking.
 *
 * Kept intentionally free of runtime imports (no Effect, no Convex, no workflow step definitions) so an organization's
 * `src/index.ts` can declare and type-check runner groups without dragging runtime step code into `convex.config.ts`.
 */

/** A filesystem mount declared on a runner group. */
export interface RunnerGroupMount {
  /** Logical filesystem resource name declared by the organization. */
  readonly resource: string;
  /** Mount path inside the worker container. */
  readonly path: string;
  /** Whether the mount is read-only. */
  readonly readOnly: boolean;
}

/** Resource envelope and concurrency cap declared for each machine in a runner group. */
export interface RunnerGroupResources {
  readonly cpus: number;
  readonly memoryGib: number;
  readonly maxConcurrency: number;
}

/** Network policy for machines in a runner group. */
export type RunnerGroupNetwork =
  | { readonly kind: "none" }
  | { readonly kind: "internet" }
  | { readonly kind: "addresses"; readonly addresses: ReadonlyArray<string>; readonly ports: ReadonlyArray<number> };

/**
 * An organization-declared runner group backed by a declared stateless compute connector and pinned to a literal
 * container image (`Image`).
 */
export interface RunnerGroupDeclaration<Name extends string = string, Image extends string = string, Compute extends string = string> {
  readonly name: Name;
  /** Name of the organization's declared compute connector (`jive-resource-provider-compute`). */
  readonly compute: Compute;
  /** Exact literal container image this runner group runs (`"ghcr.io/..." as const`). */
  readonly image: Image;
  readonly mounts: ReadonlyArray<RunnerGroupMount>;
  readonly resources: RunnerGroupResources;
  readonly network: RunnerGroupNetwork;
}

/** Input to `defineRunnerGroup`; spread `...RUNNER_GROUP_DEFAULTS` first to keep every field explicit. */
export interface RunnerGroupInput<Name extends string, Image extends string, Compute extends string> {
  readonly name: Name;
  readonly compute: Compute;
  readonly image: Image;
  readonly mounts: ReadonlyArray<RunnerGroupMount>;
  readonly resources: RunnerGroupResources;
  readonly network: RunnerGroupNetwork;
}

/** Default mounts, resources and network settings for `defineRunnerGroup`. */
export const RUNNER_GROUP_DEFAULTS: Pick<RunnerGroupDeclaration, "mounts" | "resources" | "network"> = {
  mounts: [],
  resources: { cpus: 1, memoryGib: 1, maxConcurrency: 1 },
  network: { kind: "none" },
};

/** Any step contract or machine spec declaring a literal container image. */
export interface ImageRequirement<Image extends string = string> {
  readonly image: Image;
}

/** Extracts the required container image from a step contract (`{ image }` or `{ machine: { image } }`). */
export type RequiredImageOf<Target> = Target extends { readonly image: infer Image extends string }
  ? Image
  : Target extends { readonly machine: { readonly image: infer Image extends string } }
    ? Image
    : never;

/**
 * Evaluates to `true` only when both `GroupImage` and `StepImage` are exact identical string literals.
 * Rejects both mismatched literals and widened `string` types so omitting `as const` cannot bypass image checking.
 */
export type IsExactLiteralImage<GroupImage extends string, StepImage extends string> = string extends GroupImage
  ? false
  : string extends StepImage
    ? false
    : [GroupImage] extends [StepImage]
      ? [StepImage] extends [GroupImage]
        ? true
        : false
      : false;

/** Compile-time diagnostic type surfaced when a runner group's literal image does not match a step's literal image. */
export interface RunnerGroupImageMismatch<ExpectedImage extends string, ActualImage extends string> {
  readonly __runnerGroupImageMismatch: `Runner group image "${ActualImage}" does not match step image "${ExpectedImage}"`;
}

/**
 * Constrains `Group` to match `StepImage` literally; otherwise resolves to `RunnerGroupImageMismatch`, producing a
 * clear TypeScript compilation failure at the binding site.
 */
export type CompatibleRunnerGroup<StepImage extends string, Group extends RunnerGroupDeclaration> =
  IsExactLiteralImage<Group["image"], StepImage> extends true ? Group : RunnerGroupImageMismatch<StepImage, Group["image"]>;

/** Pure map of step IDs to their literal container image requirements, import-free for `src/index.ts`. */
export type WorkflowStepImages = Readonly<Record<string, ImageRequirement>>;

/**
 * Extracts the compile-time `WorkflowStepImages` map from any workflow definition carrying a `stepImages` contract
 * (such as a workflow built with `Workflow.make`), keeping this module 100% pure and import-free.
 */
export type WorkflowStepImagesOf<Workflow> = Workflow extends { readonly stepImages: infer StepImages extends WorkflowStepImages } ? StepImages : never;

/** Verified binding of one workflow step to a runner group with a matching literal container image. */
export interface BoundRunnerGroup<
  WorkflowName extends string = string,
  StepName extends string = string,
  GroupName extends string = string,
  Image extends string = string,
> {
  readonly workflow: WorkflowName;
  readonly step: StepName;
  readonly runnerGroup: GroupName;
  readonly compute: string;
  readonly image: Image;
}

/** Maps every step of `Steps` to the verified `BoundRunnerGroup` produced by `bindWorkflowRunnerGroups`. */
export type BoundWorkflowRunnerGroups<
  WorkflowName extends string,
  Steps extends WorkflowStepImages,
  Bindings extends { readonly [StepId in keyof Steps]: RunnerGroupDeclaration },
> = {
  readonly [StepId in keyof Steps & string]: BoundRunnerGroup<WorkflowName, StepId, Bindings[StepId]["name"], Steps[StepId]["image"]>;
};

/**
 * Union of verified `BoundRunnerGroup` entries returned by `bindWorkflowRunnerGroups`, preserving literal `workflow`,
 * `step`, `runnerGroup` (`Bindings[StepId]["name"]`), and `image` types so organization manifests can reject undeclared
 * runner group names at compile time.
 */
export type BoundWorkflowRunnerGroup<
  WorkflowName extends string,
  Steps extends WorkflowStepImages,
  Bindings extends Readonly<Record<string, RunnerGroupDeclaration>>,
> = {
  [StepId in keyof Steps & string]: StepId extends keyof Bindings
    ? BoundRunnerGroup<WorkflowName, StepId, Bindings[StepId]["name"], Steps[StepId]["image"]>
    : never;
}[keyof Steps & string];

const isBoundWorkflowGroup = <WorkflowName extends string, Steps extends WorkflowStepImages, Bindings extends Readonly<Record<string, RunnerGroupDeclaration>>>(
  value: BoundRunnerGroup<WorkflowName>,
): value is BoundWorkflowRunnerGroup<WorkflowName, Steps, Bindings> & BoundRunnerGroup<WorkflowName> => value.runnerGroup.length > 0;

const isNonEmpty = (value: string): boolean => value.trim().length > 0 && value.trim() === value;

const validatePositiveFinite = (label: string, value: number): void => {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`Runner group ${label} must be a positive finite number, got ${value}`);
  }
};

/**
 * Declares a typed runner group pinned to a literal container image (`Image`).
 * Preserves literal `name`, `compute`, and `image` types so downstream step bindings are checked at compile time.
 */
export const defineRunnerGroup = <const Name extends string, const Image extends string, const Compute extends string>(
  input: RunnerGroupInput<Name, Image, Compute>,
): RunnerGroupDeclaration<Name, Image, Compute> => {
  if (!isNonEmpty(input.name)) throw new TypeError("Runner group name must be a non-empty trimmed string");
  if (!isNonEmpty(input.compute)) throw new TypeError(`Runner group "${input.name}" compute connector must be a non-empty trimmed string`);
  if (!isNonEmpty(input.image)) throw new TypeError(`Runner group "${input.name}" image must be a non-empty trimmed string`);
  validatePositiveFinite("cpus", input.resources.cpus);
  validatePositiveFinite("memoryGib", input.resources.memoryGib);
  if (!Number.isInteger(input.resources.maxConcurrency) || input.resources.maxConcurrency < 1) {
    throw new RangeError(`Runner group "${input.name}" maxConcurrency must be an integer >= 1, got ${input.resources.maxConcurrency}`);
  }
  const mounts: Array<RunnerGroupMount> = [];
  for (const mount of input.mounts) {
    if (!isNonEmpty(mount.resource)) throw new TypeError(`Runner group "${input.name}" mount resource must be a non-empty trimmed string`);
    if (!isNonEmpty(mount.path)) throw new TypeError(`Runner group "${input.name}" mount path must be a non-empty trimmed string`);
    mounts.push({ resource: mount.resource, path: mount.path, readOnly: mount.readOnly });
  }
  const network: RunnerGroupNetwork =
    input.network.kind === "addresses"
      ? { kind: "addresses", addresses: [...input.network.addresses], ports: [...input.network.ports] }
      : { kind: input.network.kind };
  return {
    name: input.name,
    compute: input.compute,
    image: input.image,
    mounts,
    resources: { cpus: input.resources.cpus, memoryGib: input.resources.memoryGib, maxConcurrency: input.resources.maxConcurrency },
    network,
  };
};

/**
 * Binds a single workflow step to a declared runner group, enforcing exact literal container image equality at both
 * compile time and runtime.
 */
export const bindRunnerGroup = <
  const WorkflowName extends string,
  const StepName extends string,
  const StepImage extends string,
  const Group extends RunnerGroupDeclaration,
>(input: {
  readonly workflow: WorkflowName;
  readonly step: StepName;
  readonly stepImage: StepImage;
  readonly runnerGroup: CompatibleRunnerGroup<StepImage, Group>;
}): BoundRunnerGroup<WorkflowName, StepName, Group["name"], StepImage> => {
  if (!isNonEmpty(input.workflow)) throw new TypeError("Workflow name must be a non-empty trimmed string");
  if (!isNonEmpty(input.step)) throw new TypeError("Step name must be a non-empty trimmed string");
  if (!isNonEmpty(input.stepImage)) throw new TypeError("Step image must be a non-empty trimmed string");
  if (!("image" in input.runnerGroup) || !("name" in input.runnerGroup) || !("compute" in input.runnerGroup)) {
    throw new TypeError("Invalid runner group declaration");
  }
  if (input.runnerGroup.image !== input.stepImage) {
    const groupName = input.runnerGroup.name;
    const groupImage = input.runnerGroup.image;
    throw new TypeError(`Runner group "${groupName}" image "${groupImage}" does not match step ${input.workflow}.${input.step} image "${input.stepImage}"`);
  }
  return {
    workflow: input.workflow,
    step: input.step,
    runnerGroup: input.runnerGroup.name,
    compute: input.runnerGroup.compute,
    image: input.stepImage,
  };
};

/**
 * Binds every step of a pure `WorkflowStepImages` contract to declared runner groups, rejecting any literal container
 * image mismatch at compile time and failing closed at runtime.
 */
export const bindWorkflowRunnerGroups = <
  const WorkflowName extends string,
  const Steps extends WorkflowStepImages,
  const Bindings extends Readonly<Record<string, RunnerGroupDeclaration>>,
>(input: {
  readonly workflow: WorkflowName;
  readonly steps: Steps;
  readonly bindings: Bindings & {
    readonly [StepId in keyof Steps]: StepId extends keyof Bindings
      ? CompatibleRunnerGroup<NoInfer<Steps[StepId]["image"]>, NoInfer<Bindings[StepId]>>
      : RunnerGroupDeclaration<string, NoInfer<Steps[StepId]["image"]>>;
  };
}): ReadonlyArray<BoundWorkflowRunnerGroup<WorkflowName, Steps, Bindings>> => {
  if (!isNonEmpty(input.workflow)) throw new TypeError("Workflow name must be a non-empty trimmed string");
  const bindingEntries = Object.entries<RunnerGroupDeclaration | RunnerGroupImageMismatch<string, string>>(input.bindings);
  const results: Array<BoundWorkflowRunnerGroup<WorkflowName, Steps, Bindings>> = [];
  for (const [stepId, requirement] of Object.entries<ImageRequirement>(input.steps)) {
    let found = false;
    for (const [boundStep, candidate] of bindingEntries) {
      if (boundStep !== stepId) continue;
      if (!("image" in candidate && "name" in candidate && "compute" in candidate)) {
        throw new TypeError(`Invalid runner group binding for step ${input.workflow}.${stepId}`);
      }
      if (!isNonEmpty(candidate.name)) {
        throw new TypeError(`Runner group name for step ${input.workflow}.${stepId} must be a non-empty trimmed string`);
      }
      if (candidate.image !== requirement.image) {
        throw new TypeError(
          `Runner group "${candidate.name}" image "${candidate.image}" does not match step ${input.workflow}.${stepId} image "${requirement.image}"`,
        );
      }
      const entry: BoundRunnerGroup<WorkflowName> = {
        workflow: input.workflow,
        step: stepId,
        runnerGroup: candidate.name,
        compute: candidate.compute,
        image: requirement.image,
      };
      if (isBoundWorkflowGroup<WorkflowName, Steps, Bindings>(entry)) {
        results.push(entry);
      }
      found = true;
      break;
    }
    if (!found) {
      throw new TypeError(`Missing runner group binding for step ${input.workflow}.${stepId}`);
    }
  }
  return results;
};
