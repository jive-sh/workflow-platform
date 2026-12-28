import type { GenericActionCtx, GenericDataModel } from "convex/server";
import { v, type Infer } from "convex/values";
import { Option, Record } from "effect";
import { stepKindValidator } from "../graph";

/** Vendor-agnostic observability provider identifiers matching `jive-resource-provider-observability`. */
export const WORKFLOW_TELEMETRY_NAMESPACE = "workflows";
export const OBSERVABILITY_PROVIDER = "observability";
export const OBSERVABILITY_METRIC_RESOURCE = "metric";
export const OBSERVABILITY_INGEST_BATCH_ACTION = "ingestBatch";

/** Metric names emitted for workflow step wait/input time and active execution time. */
export const WORKFLOW_STEP_WAIT_DURATION_METRIC = "workflow.step.wait_duration";
export const WORKFLOW_STEP_WAITS_METRIC = "workflow.step.waits";
export const WORKFLOW_STEP_DURATION_METRIC = "workflow.step.duration";
export const WORKFLOW_STEP_RUNS_METRIC = "workflow.step.runs";

export const stepWaitKindValidator = v.union(v.literal("queue"), v.literal("input"), v.literal("retry"));
export type StepWaitKind = Infer<typeof stepWaitKindValidator>;

export const stepWaitOutcomeValidator = v.union(v.literal("started"), v.literal("resumed"), v.literal("withdrawn"));
export type StepWaitOutcome = Infer<typeof stepWaitOutcomeValidator>;

export const stepExecutionOutcomeValidator = v.union(
  v.literal("completed"),
  v.literal("failed"),
  v.literal("outside_failed"),
  v.literal("lease_expired"),
  v.literal("withdrawn"),
);
export type StepExecutionOutcome = Infer<typeof stepExecutionOutcomeValidator>;

export const stepWaitTelemetryEventValidator = v.object({
  kind: v.literal("wait"),
  workflow: v.string(),
  stepId: v.string(),
  stepKind: v.optional(stepKindValidator),
  waitKind: stepWaitKindValidator,
  outcome: stepWaitOutcomeValidator,
  timestamp: v.number(),
  waitMs: v.number(),
  worker: v.optional(v.string()),
  model: v.optional(v.string()),
  inputEvent: v.optional(v.string()),
});
export type StepWaitTelemetryEvent = Infer<typeof stepWaitTelemetryEventValidator>;

export const stepExecutionTelemetryEventValidator = v.object({
  kind: v.literal("execution"),
  workflow: v.string(),
  stepId: v.string(),
  stepKind: stepKindValidator,
  outcome: stepExecutionOutcomeValidator,
  timestamp: v.number(),
  durationMs: v.number(),
  call: v.number(),
  endState: v.optional(v.string()),
  worker: v.optional(v.string()),
  model: v.optional(v.string()),
});
export type StepExecutionTelemetryEvent = Infer<typeof stepExecutionTelemetryEventValidator>;

export const stepTelemetryEventValidator = v.union(stepWaitTelemetryEventValidator, stepExecutionTelemetryEventValidator);
export type StepTelemetryEvent = Infer<typeof stepTelemetryEventValidator>;

export type StepTelemetryMetricKind = "gauge" | "counter" | "histogram";

/** Mirrors `MetricSample` in `jive-resource-provider-observability`. */
export interface StepTelemetryMetricSample {
  readonly timestamp: number;
  readonly value: number;
  readonly kind: StepTelemetryMetricKind;
  readonly attributes: Readonly<Record<string, string>>;
}

/** Mirrors `MetricBatchItem` in `jive-resource-provider-observability`. */
export interface StepTelemetryMetricItem {
  readonly name: string;
  readonly unit: string;
  readonly samples: ReadonlyArray<StepTelemetryMetricSample>;
}

/** A vendor-agnostic metric batch ready for `observability.metric` `ingestBatch`. */
export interface StepTelemetryMetricBatch {
  readonly namespace: string;
  readonly workflow: string;
  readonly metrics: ReadonlyArray<StepTelemetryMetricItem>;
}

/** Action context surface needed by step telemetry sinks, compatible with any Convex `GenericActionCtx`. */
export type StepTelemetryActionCtx = Pick<GenericActionCtx<GenericDataModel>, "runQuery" | "runMutation" | "runAction">;

/**
 * Organization-provided sink that forwards a workflow step telemetry batch to the organization's connected
 * observability connector (`observability.metric` `ingestBatch`). Callers run this asynchronously after step
 * lifecycle transitions commit and fail open on any error.
 */
export type EmitStepTelemetry = (ctx: StepTelemetryActionCtx, batch: StepTelemetryMetricBatch) => Promise<void>;

const MAX_DEVICE_LENGTH = 64;
const MAX_MODEL_LENGTH = 128;
const MAX_ATTRIBUTE_LENGTH = 128;

const sanitizedAttribute = (maybeRaw: Option.Option<string>, maxLength = MAX_ATTRIBUTE_LENGTH): Option.Option<string> =>
  Option.filter(
    Option.map(maybeRaw, (raw) =>
      raw
        .replace(/[\p{Cc}\p{Cf}]+/gu, "")
        .trim()
        .slice(0, maxLength),
    ),
    (clean) => clean !== "",
  );

/** Clamps a duration in milliseconds to a finite non-negative integer. Pure. */
export const clampDurationMs = (durationMs: number): number => (Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : 0);

/** Ensures a valid Unix millisecond timestamp for OTLP ingest. Pure. */
export const normalizeTimestampMs = (timestampMs: number, fallbackMs: number = Date.now()): number =>
  Number.isFinite(timestampMs) && timestampMs > 0 ? Math.round(timestampMs) : Math.round(fallbackMs);

/**
 * Classifies a worker identifier into low-cardinality `worker_kind` and bounded `device` attributes.
 * Ephemeral compute worker IDs (`compute:<pool>/<id>`) are collapsed to `device: "compute"` to prevent
 * unbounded metric cardinality while preserving managed device visibility. Pure.
 */
export const classifyWorkerTelemetry = (
  maybeWorker: Option.Option<string>,
): {
  readonly maybeWorkerKind: Option.Option<"compute" | "managed">;
  readonly maybeDevice: Option.Option<string>;
} => {
  const maybeClean = sanitizedAttribute(maybeWorker, MAX_DEVICE_LENGTH);
  if (Option.isNone(maybeClean)) {
    return { maybeWorkerKind: Option.none(), maybeDevice: Option.none() };
  }
  if (maybeClean.value.startsWith("compute:")) {
    return {
      maybeWorkerKind: Option.some("compute"),
      maybeDevice: Option.some("compute"),
    };
  }
  return { maybeWorkerKind: Option.some("managed"), maybeDevice: maybeClean };
};

/**
 * Builds low-cardinality `observability.metric` `ingestBatch` metrics for a workflow step lifecycle event:
 * - Wait/input transitions emit `workflow.step.wait_duration` (ms histogram) and `workflow.step.waits` (counter).
 * - Execution end transitions emit `workflow.step.duration` (ms histogram) and `workflow.step.runs` (counter).
 * Pure.
 */
export const buildStepTelemetryMetrics = (input: { readonly organization: string; readonly event: StepTelemetryEvent }): StepTelemetryMetricBatch => {
  const { event } = input;
  const timestamp = normalizeTimestampMs(event.timestamp);
  const { maybeWorkerKind, maybeDevice } = classifyWorkerTelemetry(Option.fromUndefinedOr(event.worker));
  const maybeModel = sanitizedAttribute(Option.fromUndefinedOr(event.model), MAX_MODEL_LENGTH);
  const organization = Option.getOrElse(sanitizedAttribute(Option.some(input.organization)), () => "unknown");
  const workflow = Option.getOrElse(sanitizedAttribute(Option.some(event.workflow)), () => "unknown");
  const stepId = Option.getOrElse(sanitizedAttribute(Option.some(event.stepId)), () => "unknown");

  if (event.kind === "wait") {
    const attributes: Readonly<Record<string, string>> = {
      organization,
      workflow,
      step_id: stepId,
      wait_kind: event.waitKind,
      outcome: event.outcome,
      ...Record.getSomes({
        step_kind: Option.fromUndefinedOr(event.stepKind),
        worker_kind: maybeWorkerKind,
        device: maybeDevice,
        model: maybeModel,
        input_event: sanitizedAttribute(Option.fromUndefinedOr(event.inputEvent)),
      }),
    };
    const waitMs = clampDurationMs(event.waitMs);
    return {
      namespace: WORKFLOW_TELEMETRY_NAMESPACE,
      workflow,
      metrics: [
        {
          name: WORKFLOW_STEP_WAIT_DURATION_METRIC,
          unit: "ms",
          samples: [{ timestamp, value: waitMs, kind: "histogram", attributes }],
        },
        {
          name: WORKFLOW_STEP_WAITS_METRIC,
          unit: "1",
          samples: [{ timestamp, value: 1, kind: "counter", attributes }],
        },
      ],
    };
  }

  const attributes: Readonly<Record<string, string>> = {
    organization,
    workflow,
    step_id: stepId,
    step_kind: event.stepKind,
    outcome: event.outcome,
    attempt_kind: event.call > 1 ? "retry" : "initial",
    ...Record.getSomes({
      end_state: sanitizedAttribute(Option.fromUndefinedOr(event.endState)),
      worker_kind: maybeWorkerKind,
      device: maybeDevice,
      model: maybeModel,
    }),
  };
  const durationMs = clampDurationMs(event.durationMs);
  return {
    namespace: WORKFLOW_TELEMETRY_NAMESPACE,
    workflow,
    metrics: [
      {
        name: WORKFLOW_STEP_DURATION_METRIC,
        unit: "ms",
        samples: [{ timestamp, value: durationMs, kind: "histogram", attributes }],
      },
      {
        name: WORKFLOW_STEP_RUNS_METRIC,
        unit: "1",
        samples: [{ timestamp, value: 1, kind: "counter", attributes }],
      },
    ],
  };
};
