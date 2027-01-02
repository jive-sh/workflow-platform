import { describe, expect, test } from "bun:test";
import { Option, Schema } from "effect";
import {
  eventMapperOf,
  matchingResourceStartEvents,
  TaskSchema,
  versionOf,
  withEventMapper,
  Workflow,
  type InstalledWorkflow,
  type OrganizationWorkflow,
  type ResourceEventEnvelope,
  type ResourceEventMapper,
} from "../../src";

const run = function* () {
  return Workflow.outcome("done");
};

const PrTask = TaskSchema.make({
  fields: Schema.Struct({
    repo: Schema.String,
    prNumber: Schema.Number,
    branch: Schema.String,
  }),
});

const makeWorkflow = (input: {
  readonly name: string;
  readonly resources: Readonly<Record<string, { readonly provider: string; readonly type: string }>>;
  readonly events: Record<string, Workflow.EventDefinition<typeof PrTask.fields.Type, typeof PrTask.fields.Encoded>>;
  readonly lines: ReadonlyArray<{ readonly event: string }>;
}) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: input.name,
    task: PrTask,
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    resources: input.resources,
    events: input.events,
    steps: (step) => ({ handle: step.code({ ...Workflow.STEP_DEFAULTS, endStates: ["done"], run }) }),
    lines: [
      ...input.lines.map(({ event }) => ({ ...Workflow.LINE_DEFAULTS, from: { event }, to: { step: "handle" as const } })),
      { ...Workflow.LINE_DEFAULTS, from: { step: "handle", endState: "done" }, to: { end: "done" } },
    ],
  });

describe("matchingResourceStartEvents", () => {
  const declaredRepo = { provider: "git-host", type: "repository" } as const;
  const renovate = makeWorkflow({
    name: "renovate",
    resources: { repo: declaredRepo },
    events: {
      prOpened: {
        ...Workflow.EVENT_DEFAULTS,
        kind: "task",
        maybeSource: Option.some({ resource: "repo", eventTypes: ["pull_request.opened", "pull_request.synchronize"] }),
      },
      manual: { ...Workflow.EVENT_DEFAULTS, kind: "request" },
      recheck: { ...Workflow.EVENT_DEFAULTS, kind: "change", field: "branch" },
    },
    lines: [{ event: "prOpened" }, { event: "manual" }, { event: "recheck" }],
  });
  const direct = makeWorkflow({
    name: "direct",
    resources: {},
    events: {
      onPr: {
        ...Workflow.EVENT_DEFAULTS,
        kind: "request",
        maybeSource: Option.some({ resource: "repository", eventTypes: ["pull_request.opened"] }),
      },
      onQualified: {
        ...Workflow.EVENT_DEFAULTS,
        kind: "task",
        maybeSource: Option.some({ resource: "git-host.repository", eventTypes: ["push"] }),
      },
    },
    lines: [{ event: "onPr" }, { event: "onQualified" }],
  });

  test("matches workflows by declared resource type, provider, and eventTypes", () => {
    expect(matchingResourceStartEvents([renovate, direct], { resourceType: "repository", eventType: "pull_request.opened" })).toEqual([
      { workflow: "renovate", event: "prOpened", resource: "repo", maybeDeclaredResource: Option.some(declaredRepo) },
      { workflow: "direct", event: "onPr", resource: "repository", maybeDeclaredResource: Option.none() },
    ]);

    expect(
      matchingResourceStartEvents([renovate, direct], { provider: "git-host", resourceType: "repository", eventType: "pull_request.synchronize" }),
    ).toEqual([{ workflow: "renovate", event: "prOpened", resource: "repo", maybeDeclaredResource: Option.some(declaredRepo) }]);

    expect(matchingResourceStartEvents([renovate, direct], { provider: "git-host", resourceType: "repository", eventType: "push" })).toEqual([
      { workflow: "direct", event: "onQualified", resource: "git-host.repository", maybeDeclaredResource: Option.none() },
    ]);
  });

  test("excludes workflows when provider, resourceType, or eventType does not match", () => {
    expect(matchingResourceStartEvents([renovate, direct], { provider: "gitlab-only", resourceType: "repository", eventType: "pull_request.opened" })).toEqual([
      { workflow: "direct", event: "onPr", resource: "repository", maybeDeclaredResource: Option.none() },
    ]);
    expect(matchingResourceStartEvents([renovate, direct], { resourceType: "issue", eventType: "pull_request.opened" })).toEqual([]);
    expect(matchingResourceStartEvents([renovate, direct], { resourceType: "repository", eventType: "pull_request.closed" })).toEqual([]);
  });
});

describe("event mappers on workflow definitions", () => {
  const sampleEvent: ResourceEventEnvelope = {
    provider: "git-host",
    resourceType: "repository",
    instance: "jive-sh/workflow-platform",
    eventType: "pull_request.opened",
    eventId: "evt-1",
    occurredAt: 1_700_000_000_000,
    payload: { number: 42, head: "renovate/deps", author: "renovate[bot]" },
  };

  const mapper = (event: ResourceEventEnvelope) =>
    event.payload["author"] === "renovate[bot]"
      ? Option.some({ repo: event.instance, prNumber: event.payload["number"], branch: event.payload["head"] })
      : Option.none();

  test("Workflow.make stores maybeMapEvent without changing the serialized graph or version", () => {
    const withoutMapper = makeWorkflow({
      name: "renovate",
      resources: {},
      events: {
        prOpened: { ...Workflow.EVENT_DEFAULTS, kind: "task", maybeSource: Option.some({ resource: "repo", eventTypes: ["pull_request.opened"] }) },
      },
      lines: [{ event: "prOpened" }],
    });
    const withInlineMapper = makeWorkflow({
      name: "renovate",
      resources: {},
      events: {
        prOpened: {
          ...Workflow.EVENT_DEFAULTS,
          kind: "task",
          maybeSource: Option.some({ resource: "repo", eventTypes: ["pull_request.opened"] }),
          maybeMapEvent: Option.some(mapper),
        },
      },
      lines: [{ event: "prOpened" }],
    });

    expect(withInlineMapper.graph).toEqual(withoutMapper.graph);
    expect(versionOf(withInlineMapper.graph)).toBe(versionOf(withoutMapper.graph));
    expect(eventMapperOf(withoutMapper, "prOpened")).toEqual(Option.none());
    expect(Option.flatMap(eventMapperOf(withInlineMapper, "prOpened"), (fn) => fn(sampleEvent))).toEqual(
      Option.some({ repo: "jive-sh/workflow-platform", prNumber: 42, branch: "renovate/deps" }),
    );
  });

  test("withEventMapper attaches mappers to compiled workflows without mutating the original or changing graph version", () => {
    const base = makeWorkflow({
      name: "compiled",
      resources: {},
      events: {
        prOpened: { ...Workflow.EVENT_DEFAULTS, kind: "task", maybeSource: Option.some({ resource: "repo", eventTypes: ["pull_request.opened"] }) },
        changed: { ...Workflow.EVENT_DEFAULTS, kind: "change", field: "branch" },
      },
      lines: [{ event: "prOpened" }, { event: "changed" }],
    });

    const wrapped = withEventMapper(base, "prOpened", mapper);
    expect(wrapped.graph).toEqual(base.graph);
    expect(versionOf(wrapped.graph)).toBe(versionOf(base.graph));
    expect(eventMapperOf(base, "prOpened")).toEqual(Option.none());
    expect(Option.flatMap(eventMapperOf(wrapped, "prOpened"), (fn) => fn(sampleEvent))).toEqual(
      Option.some({ repo: "jive-sh/workflow-platform", prNumber: 42, branch: "renovate/deps" }),
    );
    expect(Option.flatMap(eventMapperOf(wrapped, "prOpened"), (fn) => fn({ ...sampleEvent, payload: { author: "human" } }))).toEqual(Option.none());

    expect(() => withEventMapper(base, "missing", mapper)).toThrow("Cannot attach event mapper to unknown event missing of workflow compiled");
    expect(() => withEventMapper(base, "changed", mapper)).toThrow("Cannot attach event mapper to change event changed of workflow compiled");
  });

  test("preserves eventMappers under Pick and Omit on WorkflowDefinition while remaining runtime-safe if missing", () => {
    const built = makeWorkflow({
      name: "typed",
      resources: { repo: { provider: "git-host", type: "repository" } },
      events: {
        prOpened: { ...Workflow.EVENT_DEFAULTS, kind: "task", maybeSource: Option.some({ resource: "repo", eventTypes: ["pull_request.opened"] }) },
      },
      lines: [{ event: "prOpened" }],
    });
    const withMapper = withEventMapper(built, "prOpened", mapper);

    type PickedDefinition = Pick<Workflow.WorkflowDefinition, "name" | "graph" | "eventMappers">;
    type OmittedDefinition = Omit<Workflow.WorkflowDefinition, "graph">;
    type PickedConcrete = Pick<Workflow.WorkflowDefinition<typeof PrTask.fields, "done", never>, "name" | "graph" | "eventMappers">;
    type OmittedConcrete = Omit<Workflow.WorkflowDefinition<typeof PrTask.fields, "done", never>, "graph">;

    const picked: PickedDefinition = { name: withMapper.name, graph: withMapper.graph, eventMappers: withMapper.eventMappers };
    const omitted: OmittedDefinition = {
      name: withMapper.name,
      maybeReview: withMapper.maybeReview,
      package: withMapper.package,
      task: withMapper.task,
      endStates: withMapper.endStates,
      runnableSteps: {},
      eventMappers: withMapper.eventMappers,
      stepImages: {},
    };
    const pickedConcrete: PickedConcrete = withMapper;
    const omittedConcrete: OmittedConcrete = withMapper;
    const asOrganizationWorkflow: OrganizationWorkflow = withMapper;
    const asInstalledDefinition: InstalledWorkflow["definition"] = withMapper;

    const pickedMappers: Readonly<Record<string, ResourceEventMapper>> = picked.eventMappers;
    const omittedMappers: Readonly<Record<string, ResourceEventMapper>> = omitted.eventMappers;
    const pickedConcreteMappers: Readonly<Record<string, ResourceEventMapper>> = pickedConcrete.eventMappers;
    const omittedConcreteMappers: Readonly<Record<string, ResourceEventMapper>> = omittedConcrete.eventMappers;
    const orgMappers: Readonly<Record<string, ResourceEventMapper>> = asOrganizationWorkflow.eventMappers;
    const installedMappers: Readonly<Record<string, ResourceEventMapper>> = asInstalledDefinition.eventMappers;

    expect(Object.keys(pickedMappers)).toEqual(["prOpened"]);
    expect(Object.keys(omittedMappers)).toEqual(["prOpened"]);
    expect(Object.keys(pickedConcreteMappers)).toEqual(["prOpened"]);
    expect(Object.keys(omittedConcreteMappers)).toEqual(["prOpened"]);
    expect(Object.keys(orgMappers)).toEqual(["prOpened"]);
    expect(Object.keys(installedMappers)).toEqual(["prOpened"]);
    expect(eventMapperOf(picked, "prOpened")).toEqual(Option.some(mapper));
    expect(eventMapperOf(omitted, "prOpened")).toEqual(Option.some(mapper));

    const legacy = { ...built };
    Reflect.deleteProperty(legacy, "eventMappers");
    expect("eventMappers" in legacy).toBe(false);
    expect(eventMapperOf(legacy, "prOpened")).toEqual(Option.none());

    const wrapped = withEventMapper(legacy, "prOpened", mapper);
    expect(wrapped.graph).toEqual(legacy.graph);
    expect(eventMapperOf(legacy, "prOpened")).toEqual(Option.none());
    expect(Option.flatMap(eventMapperOf(wrapped, "prOpened"), (fn) => fn(sampleEvent))).toEqual(
      Option.some({ repo: "jive-sh/workflow-platform", prNumber: 42, branch: "renovate/deps" }),
    );
  });
});
