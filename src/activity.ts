/** A resource package owns its event and action names and payload schemas. */
export type ActivityInput = { readonly originalId?: string } & (
  | { readonly id: string; readonly name: "event"; readonly resource: string; readonly eventTypes: readonly string[] }
  | { readonly id: string; readonly name: "timer"; readonly schedule: string }
  | { readonly id: string; readonly name: "enqueue" }
)

/** Input queue name for a snapshot without a workflow-supplied label. */
export const activityInputTitle = (input: ActivityInput): string => {
  switch (input.name) {
    case "timer": return input.schedule
    case "enqueue": return "Manual trigger"
    case "event": {
      const events = input.eventTypes.join(" or ")
      if (input.resource === "workflow.list" || input.resource === "workflow.task") return events
      return "On " + (events || input.resource).replace(/[._-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2")
    }
  }
}

export type ActivityEffect =
  | { readonly op: "action" | "event"; readonly resource: string; readonly name: string }
  | { readonly op: "enqueue"; readonly target: string }

/** Only public display fields cross the organization boundary, in configured priority order. */
export interface ActivityModel {
  readonly icon: string
  readonly name: string
  /** A permitted display name, never a resource key, account path or connection ID. */
  readonly connector?: string
  /** Authorized snapshots only. Null means unavailable, [] means unsupported. */
  readonly windows?: readonly ActivityModelWindow[] | null
  /** Authorized snapshots only. Omitted by older reports and when no connector is bound. */
  readonly subscription?: ActivitySubscription
}

/** Choices in one report share an ID only when they use the same subscription. */
export interface ActivitySubscription {
  /** A position in this report, never an account, resource or connection ID. */
  readonly id: number
  /** The public plan name, such as Claude Max. Omitted when the provider does not say. */
  readonly plan?: string
}

export interface ActivityModelWindow {
  readonly window: string
  /** Remaining percentage points. Zero is a reading, null is an unknown reading. */
  readonly remainingPercent: number | null
  /** When the window starts over, in Unix milliseconds. Omitted when the provider does not say. */
  readonly resetsAt?: number
}

export interface ActivityModelGroup {
  readonly kind: "agent" | "decision"
  readonly title?: string
  readonly choices: readonly ActivityModel[]
}

export interface ActivityRuntimeModelGroup {
  readonly choices: readonly ActivityModel[]
  /** Zero-based preference for new work. Null means no eligible choice. */
  readonly active: number | null
}

export interface ActivityClassifier extends ActivityModel {
  readonly kind: "classification"
}
export const jev = { icon: "typesafe", name: "Jev", kind: "classification" } as const

export interface ActivityNode {
  readonly originalId?: string
  readonly id: string
  readonly title: string
}

export interface ActivityDescription {
  readonly title: string
  readonly description: string
  readonly effects?: readonly ActivityEffect[]
  readonly question?: string
}

export type RunnableActivity = ActivityDescription & (
  | { readonly kind: "decision"; readonly classifiers?: readonly ActivityClassifier[] }
  | { readonly kind?: "human"; readonly classifiers?: never }
)

export type ActivityStep = ActivityNode & ActivityDescription & (
  | { readonly kind: "code" | "human"; readonly modelGroup?: never; readonly models?: never; readonly workflow?: never }
  | { readonly kind: "agent"; readonly modelGroup?: string; readonly models?: readonly ActivityModel[]; readonly workflow?: never }
  | { readonly kind: "decision"; readonly modelGroup?: string; readonly models: readonly ActivityClassifier[]; readonly workflow?: never }
  /** A call waits for this child to finish. An independent enqueue is an effect. */
  | { readonly kind: "subworkflow"; readonly workflow: string; readonly modelGroup?: never; readonly models?: never }
)

export interface ActivityEdge {
  readonly id: string
  readonly from: string
  readonly to: string
  readonly guard?: string
}

export interface ActivityWorkflow extends ActivityNode {
  readonly modelGroups?: Readonly<Record<string, ActivityModelGroup>>
  readonly inputs: readonly ActivityInput[]
  readonly steps: readonly ActivityStep[]
  readonly edges: readonly ActivityEdge[]
  readonly ends?: readonly ActivityNode[]
}

/** All instants are Unix milliseconds. Durations and CPU time are in milliseconds. */
export interface ActivityTask extends ActivityNode {
  readonly runId?: string
  readonly since: number
  readonly details?: string
}

export type ActivityHours = 1 | 24 | 168
export interface ActivityStats {
  /** Retained for older readers that require the sum. */
  readonly total: number
  /** Mean of the samples ranked below. Older snapshots omit it, and each account can have a different sample count. */
  readonly average?: number
  readonly p50: number
  readonly p90: number
  readonly p99: number
}

export type ActivityAccount = { readonly provider: string; readonly model: string } & (
  | { readonly unit: "usd"; readonly subscription?: never; readonly window?: never }
  /** Attributable consumption, in percentage points of this subscription and quota window. */
  | { readonly unit: "percent"; readonly subscription: string; readonly window: string }
)

export type ActivityUsage = ActivityAccount & { readonly value: number }
export type ActivityUsageStats = ActivityAccount & { readonly stats: ActivityStats }

/** A null collection or statistic means unavailable. An empty collection or a measured zero is distinct. */
export interface ActivityWindow {
  readonly count: number | null
  readonly completed: number | null
  /** Distinct runs that finished the workflow in this window and ever visited this step or queue. */
  readonly finishedThrough?: number | null
  readonly time: ActivityStats | null
  readonly wait: ActivityStats | null
  readonly cpu: ActivityStats | null
  readonly usage: readonly ActivityUsageStats[] | null
}

export interface ActivityMeasurements {
  readonly running: readonly ActivityTask[] | null
  readonly queued: readonly ActivityTask[] | null
  readonly runningCount?: number
  readonly queuedCount?: number
  readonly windows: Readonly<Record<ActivityHours, ActivityWindow>>
}

export interface ActivityRuntime {
  readonly asOf: number
  /** Omitted groups have no current routing report. Past invocations keep their recorded choice. */
  readonly modelGroups?: Readonly<Record<string, ActivityRuntimeModelGroup>>
  readonly workflow: ActivityMeasurements
  readonly steps: Readonly<Record<string, ActivityMeasurements>>
  readonly edges: Readonly<Record<string, ActivityMeasurements>>
  readonly ends?: Readonly<Record<string, ActivityMeasurements>>
}

export interface ActivityAttempt {
  readonly runId: string
  readonly taskId: string
  readonly step: string
  readonly edge?: string
  /** The recorded input is proven to be outside the current graph. Omit when the origin is unknown. */
  readonly retiredEdge?: true
  readonly queuedAt?: number
  readonly startedAt: number
  readonly endedAt: number
  readonly cpuMs?: number
  readonly usage?: readonly ActivityUsage[]
  readonly usageIncomplete?: boolean
  /** False on an attempt that returns to the queue for retry. */
  readonly settled?: boolean
}

export interface ActivityCompletion {
  readonly runId: string
  readonly taskId: string
  readonly queuedAt?: number
  readonly startedAt?: number
  readonly endedAt: number
  readonly end?: string
}

export interface ActivityHistory {
  readonly workflow: ActivityWorkflow
  readonly modelGroups?: Readonly<Record<string, ActivityRuntimeModelGroup>>
  readonly asOf: number
  readonly attempts: readonly ActivityAttempt[] | null
  readonly completions: readonly ActivityCompletion[] | null
  readonly running: readonly (ActivityTask & { readonly step: string; readonly edge?: string; readonly queuedAt?: number })[] | null
  readonly queued: readonly (ActivityTask & ({ readonly edge: string } | { readonly step: string }))[] | null
  /** First admission per workflow run, including unfinished runs. Omit if the source does not record arrivals. */
  readonly arrivals?: readonly number[]
}
