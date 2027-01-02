/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    events: {
      deliverResourceEvent: FunctionReference<
        "mutation",
        "internal",
        {
          affinityBranch?: { branch: string; repo: string };
          event: string;
          eventId: string;
          fields: any;
          files?: Array<{ name: string; ref: string }>;
          occurredAt?: number;
          workflow: string;
        },
        | { status: "started"; taskId: string }
        | { status: "duplicate"; taskId: string },
        Name
      >;
      refuseTimerTurn: FunctionReference<
        "mutation",
        "internal",
        {
          event: string;
          generation?: number;
          reason: string;
          workflow: string;
        },
        null,
        Name
      >;
      skippedTimerTurns: FunctionReference<
        "query",
        "internal",
        { workflow: string },
        Array<{ at: number; event: string; reason: string; skipped: number }>,
        Name
      >;
      startTimerTurn: FunctionReference<
        "mutation",
        "internal",
        { event: string; generation?: number; workflow: string },
        null,
        Name
      >;
    };
    places: {
      pendingForUpgrade: FunctionReference<
        "query",
        "internal",
        { lines: Array<string>; workflow: string },
        Array<{
          enteredAt: number;
          fields: any;
          files: Array<{ name: string; ref: string }>;
          line: string;
          startedBy: string;
          task: string;
        }> | null,
        Name
      >;
      tasksAt: FunctionReference<
        "query",
        "internal",
        {
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
          place:
            | { line: string }
            | { step: string }
            | { end: string }
            | { inFrontOf: string };
          workflow: string;
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            enteredAt: number;
            fields: any;
            note?: string;
            run?: {
              call: number;
              heartbeatAt?: number;
              startedAt: number;
              worker?: string;
            };
            startedBy: string;
            task: string;
          }>;
        },
        Name
      >;
    };
    retention: {
      pruneNow: FunctionReference<
        "action",
        "internal",
        { now?: number; workflow: string },
        { runs: number; turnTasks: number },
        Name
      >;
      takeReleasedFiles: FunctionReference<
        "mutation",
        "internal",
        {},
        {
          files: Array<{
            ref: string;
            run?: string;
            task: string;
            taskGone: boolean;
            workflow: string;
          }>;
          more: boolean;
        },
        Name
      >;
    };
    steps: {
      activityFinished: FunctionReference<
        "query",
        "internal",
        { workflow: string; asOf: number },
        import("../../src/activity").ActivityFinished,
        Name
      >;
      activityNow: FunctionReference<
        "query",
        "internal",
        { workflow: string },
        import("../../src/activity").ActivityNow,
        Name
      >;
      activityRuntime: FunctionReference<
        "query",
        "internal",
        { workflow: string; asOf: number },
        import("../../src/activity").ActivityRuntime,
        Name
      >;
      recentRuns: FunctionReference<
        "query",
        "internal",
        { limit: number; step: string; workflow: string },
        Array<{
          endState?: string;
          endedAt?: number;
          error?: string;
          modelChoice?: { connector: string; model: string; resource: string };
          status: string;
        }>,
        Name
      >;
      stepRuns: FunctionReference<
        "query",
        "internal",
        {
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
          since?: number;
          step: string;
          workflow: string;
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            agent?: string;
            call: number;
            endState?: string;
            endedAt?: number;
            error?: string;
            modelChoice?: { connector: string; model: string; resource: string };
            reported?: {
              compiles?: number;
              usage?: Array<import("../../src/activity").ActivityUsage>;
            };
            skippedOthers?: Array<{
              reason: string;
              task: string;
              workflow: string;
            }>;
            spend: {
              cacheRead: number;
              cacheWrite: number;
              compiles: number;
              costUsd: number;
              fresh: number;
              output: number;
              requests: number;
            };
            startedAt: number;
            status: string;
            task: string;
            transcripts: Array<{ name: string; ref: string }>;
          }>;
        },
        Name
      >;
      stepStats: FunctionReference<
        "query",
        "internal",
        { since: number; step: string; until?: number; workflow: string },
        {
          agents: Array<{ agent: string; runs: number }>;
          calls: number;
          countedSince?: number;
          cpuSeconds: { child: number; childUnknownRuns?: number; own: number };
          endStates: Array<{ endState: string; runs: number }>;
          failed: number;
          filesWritten: number;
          peakMemoryMb: number;
          perTask: {
            cpuSeconds: { median: number; p90: number };
            tokens: { median: number; p90: number };
            wallSeconds: { median: number; p90: number };
          };
          running: number;
          spend: {
            cacheRead: number;
            cacheWrite: number;
            compiles: number;
            costUsd: number;
            fresh: number;
            output: number;
            requests: number;
          };
          tasks: number;
          usageIncompleteRuns?: number;
          wallSeconds: number;
        },
        Name
      >;
      subWorkflowSpend: FunctionReference<
        "query",
        "internal",
        {
          parent: { step: string; workflow: string };
          since: number;
          until?: number;
        },
        {
          parentTasks: number;
          perParentTaskTokens: { median: number; p90: number };
          spend: {
            cacheRead: number;
            cacheWrite: number;
            compiles: number;
            costUsd: number;
            fresh: number;
            output: number;
            requests: number;
          };
        },
        Name
      >;
    };
    tasks: {
      claimKey: FunctionReference<
        "mutation",
        "internal",
        {
          key: string;
          takeOverFrom: Array<string>;
          task: string;
          workflow: string;
        },
        | { kind: "held" }
        | {
            at:
              | { line: string }
              | { step: string }
              | { end: string }
              | { manual: string };
            kind: "heldByOther";
            taskId: string;
          },
        Name
      >;
      create: FunctionReference<
        "mutation",
        "internal",
        {
          affinityBranch?: { branch: string; repo: string };
          event?: string;
          fields: any;
          files?: Array<{ name: string; ref: string }>;
          parent?: {
            entryIndex: number;
            flow: string;
            step: string;
            task: string;
            workflow: string;
          };
          workflow: string;
        },
        string,
        Name
      >;
      find: FunctionReference<
        "query",
        "internal",
        {
          at?:
            | { line: string }
            | { step: string }
            | { end: string }
            | { inFrontOf: string };
          limit: number;
          where?: any;
          workflow: string;
        },
        Array<{
          at:
            | { line: string }
            | { step: string }
            | { end: string }
            | { manual: string };
          fields: any;
          files: Array<{ name: string; ref: string }>;
          notes: Array<{
            at: number;
            by?: { step: string; task: string; workflow: string };
            note: string;
            step?: string;
            workflow: string;
          }>;
          taskId: string;
        }>,
        Name
      >;
      get: FunctionReference<
        "query",
        "internal",
        { task: string },
        null | {
          affinityBranch?: { branch: string; repo: string };
          createdAt?: number;
          endedAs?: string;
          fields: any;
          files: Array<{ name: string; ref: string }>;
          id: string;
          parent?: {
            entryIndex: number;
            flow: string;
            step: string;
            task: string;
            workflow: string;
          };
          olderStepRunsLeftOut?: true;
          places: Array<{ place: string; startedBy: string }>;
          stepRuns: Array<{
            agent?: string;
            call: number;
            endState?: string;
            endedAt?: number;
            error?: string;
            files: Array<string>;
            modelChoice?: { connector: string; model: string; resource: string };
            note?: string;
            reported?: {
              compiles?: number;
              usage?: Array<import("../../src/activity").ActivityUsage>;
            };
            skippedOthers?: Array<{
              reason: string;
              task: string;
              workflow: string;
            }>;
            spend: {
              cacheRead: number;
              cacheWrite: number;
              compiles: number;
              costUsd: number;
              fresh: number;
              output: number;
              requests: number;
            };
            startedAt: number;
            status: string;
            step: string;
            transcripts: Array<{ name: string; ref: string }>;
            used: {
              childCpuSeconds?: number;
              filesWritten: number;
              ownCpuSeconds: number;
              peakMemoryMb: number;
            };
            version: string;
            worker?: string;
          }>;
          withdrawn?: { at: number; endState: string; note: string };
          workflow: string;
        },
        Name
      >;
      importTask: FunctionReference<
        "mutation",
        "internal",
        {
          at:
            { end: string } | { line: string } | { from: string; step: string };
          createdAt?: number;
          enteredAt: number;
          fields: any;
          files?: Array<{ name: string; ref: string }>;
          key?: string;
          notBefore?: number;
          notes: Array<{
            at: number;
            by?: { step: string; task: string; workflow: string };
            note: string;
            ordinal?: number;
            step?: string;
          }>;
          owner: {
            generation: number;
            id: string;
            version: string;
            workflow: string;
          };
          priorFailures?: number;
          sourceId: string;
          sourceKeys?: Array<string>;
          startedBy: string;
          travelled?: Array<{ line: string; times: number }>;
          workflow: string;
        },
        string,
        Name
      >;
      list: FunctionReference<
        "query",
        "internal",
        {
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
          workflow: string;
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            at:
              | { line: string }
              | { step: string }
              | { end: string }
              | { manual: string };
            createdAt?: number;
            endedAs?: string;
            fields: any;
            id: string;
          }>;
        },
        Name
      >;
      migrationOwner: FunctionReference<
        "query",
        "internal",
        { workflow: string },
        { generation: number; id: string; version: string; workflow: string },
        Name
      >;
      moveTo: FunctionReference<
        "mutation",
        "internal",
        { step: string; task: string; workflow: string },
        | { status: "moved"; step: string }
        | { status: "running"; step: string }
        | { status: "notFound" }
        | { status: "refused"; reason: string },
        Name
      >;
      moveToFront: FunctionReference<
        "mutation",
        "internal",
        { note: string; tasks: Array<string>; workflow: string },
        { moved: Array<string>; notWaiting: Array<string> },
        Name
      >;
      notes: FunctionReference<
        "query",
        "internal",
        { task: string },
        Array<{
          at: number;
          by?: { step: string; task: string; workflow: string };
          note: string;
          step?: string;
          workflow: string;
        }>,
        Name
      >;
      notesPage: FunctionReference<
        "query",
        "internal",
        {
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
          task: string;
          workflow: string;
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            at: number;
            by?: { step: string; task: string; workflow: string };
            note: string;
            step?: string;
            workflow: string;
          }>;
        } | null,
        Name
      >;
      recordSubWorkflowTask: FunctionReference<
        "mutation",
        "internal",
        { entryIndex: number; flow: string; task: string },
        null,
        Name
      >;
      requeue: FunctionReference<
        "mutation",
        "internal",
        { event: string; fields?: any; note: string; task: string },
        null,
        Name
      >;
      runTranscript: FunctionReference<
        "query",
        "internal",
        {
          call: number;
          step: string;
          task: string;
          transcript: number;
          workflow: string;
        },
        null | { file: { name: string; ref: string }; run: string; task: string },
        Name
      >;
      setFields: FunctionReference<
        "mutation",
        "internal",
        {
          fields: any;
          files?: Array<{ name: string; ref: string }>;
          task: string;
        },
        null,
        Name
      >;
      status: FunctionReference<
        "query",
        "internal",
        { task: string },
        | null
        | { at: number; endState: string; state: "withdrawn" }
        | { at: number; endedAs: string; fields: any; state: "ended" }
        | { since: number; state: "inStep"; step: string }
        | { state: "queued"; step: string },
        Name
      >;
      subWorkflowTaskEnded: FunctionReference<
        "mutation",
        "internal",
        {
          endState: string;
          entryIndex: number;
          fields: any;
          flow: string;
          task: string;
          workflow: string;
        },
        null,
        Name
      >;
      subWorkflowTaskOf: FunctionReference<
        "query",
        "internal",
        { entryIndex: number; flow: string },
        null | { task?: string },
        Name
      >;
      subWorkflowTasks: FunctionReference<
        "query",
        "internal",
        { task: string },
        Array<{
          endedAs?: string;
          entryIndex: number;
          task?: string;
          workflow: string;
        }>,
        Name
      >;
      sweepSubWorkflowSteps: FunctionReference<
        "mutation",
        "internal",
        { olderThanMs: number; upTo: number; workflow: string },
        { continued: number; restarted: number },
        Name
      >;
      unendedFirstSubWorkflowTaskOfNewestFlow: FunctionReference<
        "query",
        "internal",
        { startedBy: string; step: string; workflow: string },
        null | { task?: string },
        Name
      >;
      waitsToBeTaken: FunctionReference<
        "query",
        "internal",
        { task: string },
        boolean,
        Name
      >;
      withdraw: FunctionReference<
        "mutation",
        "internal",
        { endState: string; note: string; task: string },
        | { outcome: "withdrawn" }
        | { outcome: "whenStepEnds"; step: string }
        | { at: number; outcome: "alreadyWithdrawn"; step?: string },
        Name
      >;
      writeOther: FunctionReference<
        "mutation",
        "internal",
        {
          by: { step: string; task: string; workflow: string };
          fields?: any;
          files?: Array<{ name: string; ref: string }>;
          note: string;
          requeue?: { event: string };
          task: string;
        },
        null | string,
        Name
      >;
    };
    worker: {
      admissiblePoolTasks: FunctionReference<
        "query",
        "internal",
        {
          admittedSoFar?: { agents: number; arrivals: number; cpu: number };
          after?: {
            creationTime: number;
            enteredAt: number;
            flowId: string;
            sameEnteredAtSkip: number;
          };
          limit: number;
          steps: Array<string>;
          workflow: string;
        },
        {
          more: boolean;
          tasks: Array<{
            affinityKey?: string;
            budget: "agents" | "cpu";
            creationTime: number;
            dedupKey: string;
            enteredAt: number;
            flowId: string;
            isArrival: boolean;
            step: string;
            taskId: string;
            workflow: string;
          }>;
        },
        Name
      >;
      complete: FunctionReference<
        "mutation",
        "internal",
        {
          endState: string;
          fields?: any;
          files?: Array<{ name: string; ref: string }>;
          listed?: Array<any>;
          measurements?: {
            usageIncomplete?: boolean;
            usage?: Array<import("../../src/activity").ActivityUsage>;
            reported?: {
              compiles?: number;
              usage?: Array<import("../../src/activity").ActivityUsage>;
            };
            agent?: string;
            files: Array<string>;
            fingerprint?: string;
            spend: {
              cacheRead: number;
              cacheWrite: number;
              compiles: number;
              costUsd: number;
              fresh: number;
              output: number;
              requests: number;
            };
            transcripts: Array<{ name: string; ref: string }>;
            used: {
              childCpuSeconds?: number;
              filesWritten: number;
              ownCpuSeconds: number;
              peakMemoryMb: number;
            };
          };
          note?: string;
          run: string;
          skippedOthers?: Array<{
            reason: string;
            task: string;
            workflow: string;
          }>;
          workflow: string;
        },
        null | { withdrawn: { endState: string } },
        Name
      >;
      fail: FunctionReference<
        "mutation",
        "internal",
        {
          error: string;
          measurements?: {
            usageIncomplete?: boolean;
            usage?: Array<import("../../src/activity").ActivityUsage>;
            reported?: {
              compiles?: number;
              usage?: Array<import("../../src/activity").ActivityUsage>;
            };
            agent?: string;
            files: Array<string>;
            fingerprint?: string;
            spend: {
              cacheRead: number;
              cacheWrite: number;
              compiles: number;
              costUsd: number;
              fresh: number;
              output: number;
              requests: number;
            };
            transcripts: Array<{ name: string; ref: string }>;
            used: {
              childCpuSeconds?: number;
              filesWritten: number;
              ownCpuSeconds: number;
              peakMemoryMb: number;
            };
          };
          outside?: { reason: string; retryAt?: number; service: string };
          run: string;
        },
        null,
        Name
      >;
      hasMachineWork: FunctionReference<
        "query",
        "internal",
        {
          steps: Array<{ places: Array<string>; step: string }>;
          workflow: string;
        },
        boolean,
        Name
      >;
      hasTaken: FunctionReference<
        "query",
        "internal",
        { worker: string; workflow: string },
        boolean,
        Name
      >;
      heartbeat: FunctionReference<
        "mutation",
        "internal",
        { leaseMs: number; run: string },
        null | { withdrawn: { endState: string } },
        Name
      >;
      machineDemand: FunctionReference<
        "mutation",
        "internal",
        {
          available: Array<{
            most?: number;
            resource: string;
            steps: Array<string>;
          }>;
          confirm?: string;
          live: Array<{
            draining?: boolean;
            proposed?: boolean;
            resource: string;
            step?: string;
            worker: string;
          }>;
          refreshOnly?: boolean;
          workflow: string;
        },
        { drain: Array<string>; more: boolean; start: Array<string> },
        Name
      >;
      oldestTakeable: FunctionReference<
        "mutation",
        "internal",
        { steps: Array<{ drainOnly?: boolean; step: string; workflow: string }> },
        null | number,
        Name
      >;
      runOf: FunctionReference<
        "query",
        "internal",
        { run: string },
        null | {
          modelChoice?: { connector: string; model: string; resource: string };
          status: string;
          step: string;
          task: string;
          workflow: string;
        },
        Name
      >;
      take: FunctionReference<
        "mutation",
        "internal",
        {
          leaseMs: number;
          steps: Array<{
            drainOnly?: boolean;
            modelChoice?: { connector: string; model: string; resource: string };
            step: string;
            workflow: string;
          }>;
          worker: string;
        },
        null | {
          affinityBranch?: { branch: string; repo: string };
          lastFingerprint?: string;
          modelChoice?: { connector: string; model: string; resource: string };
          run: string;
          step: string;
          task: {
            fields: any;
            files: Array<{ name: string; ref: string }>;
            id: string;
            notes: Array<{
              at: number;
              by?: { step: string; task: string; workflow: string };
              note: string;
              step?: string;
              workflow: string;
            }>;
          };
          workflow: string;
        },
        Name
      >;
      takeableSteps: FunctionReference<
        "query",
        "internal",
        {
          installed?: {
            graphHash: string;
            steps: Array<{
              budget: "agents" | "cpu";
              places: Array<string>;
              step: string;
            }>;
          };
          steps: Array<string>;
          workflow: string;
        },
        null | Array<{ heads: Array<string>; step: string }>,
        Name
      >;
      waiting: FunctionReference<
        "query",
        "internal",
        { step: string; workflow: string },
        null | {
          heads: Array<string>;
          inProgress?: number;
          limit: number;
          paused: boolean;
          running: number;
        },
        Name
      >;
    };
    workerPool: {
      assignedTasks: FunctionReference<
        "query",
        "internal",
        { deviceId: string; owner: string; runnerGroup?: string },
        Array<{
          affinityKey?: string;
          assignedAt: number;
          assignmentGeneration: number;
          claimDeadlineAt: number;
          enqueuedAt: number;
          payload?: any;
          poolTaskId: string;
          runnerGroup: string;
          status: "assigned";
          step: string;
          taskId: string;
          workflow: string;
        }>,
        Name
      >;
      claimTask: FunctionReference<
        "mutation",
        "internal",
        { deviceId: string; leaseMs?: number; owner: string; poolTaskId: string },
        | {
            affinityKey?: string;
            leaseExpiresAt: number;
            payload?: any;
            poolTaskId: string;
            status: "claimed";
            step: string;
            taskId: string;
            workflow: string;
          }
        | { status: "notFound" | "notAssigned" | "expired" },
        Name
      >;
      completeTask: FunctionReference<
        "mutation",
        "internal",
        {
          deviceId: string;
          owner: string;
          poolTaskId: string;
          warmKeys?: Array<string>;
        },
        | { nextAssignedTaskId?: string; status: "completed" }
        | { status: "notFound" | "notOwned" },
        Name
      >;
      drain: FunctionReference<
        "mutation",
        "internal",
        { deviceId: string; owner: string },
        | { activeCount: number; status: "draining" }
        | { status: "notFound" },
        Name
      >;
      enqueueTask: FunctionReference<
        "mutation",
        "internal",
        {
          affinityKey?: string;
          claimTimeoutMs?: number;
          dedupKey?: string;
          leaseMs?: number;
          payload?: any;
          runnerGroup: string;
          step: string;
          taskId: string;
          workflow: string;
        },
        {
          assignedDeviceId?: string;
          assignedOwner?: string;
          claimDeadlineAt?: number;
          poolTaskId: string;
          status: "queued" | "assigned" | "claimed";
        },
        Name
      >;
      failTask: FunctionReference<
        "mutation",
        "internal",
        {
          deviceId: string;
          error: string;
          owner: string;
          poolTaskId: string;
          requeue?: boolean;
        },
        | { nextAssignedTaskId?: string; status: "failed" | "requeued" }
        | { status: "notFound" | "notOwned" },
        Name
      >;
      getWorker: FunctionReference<
        "query",
        "internal",
        { deviceId: string; owner: string },
        null | {
          activeCount: number;
          available: boolean;
          deviceId: string;
          deviceName?: string;
          expiresAt: number;
          heartbeatAt: number;
          image?: string;
          lastAssignedAt: number;
          maxConcurrency: number;
          owner: string;
          runnerGroup: string;
          state: "online" | "draining" | "offline";
          steps: Array<{ step: string; workflow: string }>;
          warmKeys: Array<string>;
        },
        Name
      >;
      heartbeat: FunctionReference<
        "mutation",
        "internal",
        {
          deviceId: string;
          owner: string;
          ttlMs?: number;
          warmKeys?: Array<string>;
        },
        | { expiresAt: number; heartbeatAt: number; status: "online" | "draining" }
        | { status: "offline" | "notRegistered" },
        Name
      >;
      register: FunctionReference<
        "mutation",
        "internal",
        {
          deviceId: string;
          deviceName?: string;
          image?: string;
          maxConcurrency?: number;
          owner: string;
          runnerGroup: string;
          steps?: Array<{ step: string; workflow: string }>;
          ttlMs?: number;
          warmKeys?: Array<string>;
        },
        {
          activeCount: number;
          assignedTaskIds: Array<string>;
          deviceId: string;
          expiresAt: number;
          heartbeatAt: number;
          maxConcurrency: number;
          owner: string;
          runnerGroup: string;
          state: "online" | "draining" | "offline";
        },
        Name
      >;
      unregister: FunctionReference<
        "mutation",
        "internal",
        { deviceId: string; owner: string },
        | { releasedTasks: number; status: "unregistered" }
        | { releasedTasks: number; status: "notFound" },
        Name
      >;
    };
    workflows: {
      counts: FunctionReference<
        "query",
        "internal",
        { workflow: string },
        {
          budgets: {
            agents: { inUse: number; limit: number };
            cpu: { inUse: number; limit: number };
          };
          ends: Array<{ end: string; tasks: number }>;
          lines: Array<{ line: string; tasks: number }>;
          manual?: Array<{ step: string; tasks: number }>;
          runLimit: {
            inProgress: number;
            limit: number | null;
            overridden: boolean;
            per: { field: string; limit: number } | null;
          };
          steps: Array<{ step: string; tasks: number }>;
        },
        Name
      >;
      get: FunctionReference<
        "query",
        "internal",
        { workflow: string },
        null | {
          budgets: { agents: number; cpu: number };
          graph: {
            budgets: { agents: number; cpu: number };
            title?: string;
            description?: string;
            endStates: Array<string>;
            events: Array<
              | { id: string; kind: "task"; source?: { resource: string; eventTypes: Array<string> } }
              | { field: string; id: string; kind: "change"; resumes?: string }
              | {
                  everyMs: number;
                  fields?: any;
                  fieldsProblem?: string;
                  id: string;
                  kind: "timer";
                }
              | { id: string; kind: "request"; source?: { resource: string; eventTypes: Array<string> } }
              | { id: string; key: string; kind: "list"; leftAs: string }
            >;
            inProgress?: { limit: number; per?: string };
            keepWarm?: { kind: "idle"; seconds: number } | { kind: "always" };
            lines: Array<{
              guard?: string;
              from:
                | { event: string }
                | { endState: string; step: string }
                | { end: string };
              id: string;
              limit?: { giveUp: string; times: number };
              to: { step: string } | { end: string };
            }>;
            modelGroups?: NonNullable<import("../../src/graph").WorkflowGraph["modelGroups"]>;
            name: string;
            resources?: Record<
              string,
              { permissions?: Array<string>; provider: string; type: string }
            >;
            retention?: { days?: number; keepAtLeastRuns?: number };
            steps: Array<{
              activity?: NonNullable<import("../../src/graph").GraphStep["activity"]>;
              affinityBranch?: { branch: string; repo: string };
              modelGroup?: string;
              access?: {
                resources?: Array<string>;
                services: Array<string>;
                tasks?: { read: Array<string>; write: Array<string> };
              };
              endStates: Array<string>;
              id: string;
              inputsSettledBy?: Array<string>;
              kind: "code" | "agent" | "workflow";
              machine?: {
                command: Array<string>;
                cpus: number;
                filesystems: Array<{
                  filesystem: string;
                  path: string;
                  readOnly?: boolean;
                }>;
                gitMirrors?: string;
                image: string;
                memoryGib: number;
                module?: string;
                most?: number;
                network:
                  | { kind: "none" }
                  | { kind: "internet" }
                  | {
                      addresses: Array<string>;
                      kind: "addresses";
                      ports?: Array<number>;
                    };
                timeoutSeconds: number;
              };
              retention?: { days?: number; keepAtLeastRuns?: number };
              retries?: { delayMs: number; giveUp: string; limit: number };
              syncs?: string;
              workflow?: {
                collect?: { endState: string; into: string };
                each?: string;
                name: string;
                returns?: Array<string>;
              };
            }>;
          };
          package?: { name: string; repository?: string; version: string };
          version: string;
        },
        Name
      >;
      overview: FunctionReference<
        "query",
        "internal",
        {
          installed: {
            budgets: { agents: number; cpu: number };
            title?: string;
            description?: string;
            endStates: Array<string>;
            events: Array<
              | { id: string; kind: "task"; source?: { resource: string; eventTypes: Array<string> } }
              | { field: string; id: string; kind: "change"; resumes?: string }
              | {
                  everyMs: number;
                  fields?: any;
                  fieldsProblem?: string;
                  id: string;
                  kind: "timer";
                }
              | { id: string; kind: "request"; source?: { resource: string; eventTypes: Array<string> } }
              | { id: string; key: string; kind: "list"; leftAs: string }
            >;
            inProgress?: { limit: number; per?: string };
            keepWarm?: { kind: "idle"; seconds: number } | { kind: "always" };
            lines: Array<{
              guard?: string;
              from:
                | { event: string }
                | { endState: string; step: string }
                | { end: string };
              id: string;
              limit?: { giveUp: string; times: number };
              to: { step: string } | { end: string };
            }>;
            modelGroups?: NonNullable<import("../../src/graph").WorkflowGraph["modelGroups"]>;
            name: string;
            resources?: Record<
              string,
              { permissions?: Array<string>; provider: string; type: string }
            >;
            retention?: { days?: number; keepAtLeastRuns?: number };
            steps: Array<{
              activity?: NonNullable<import("../../src/graph").GraphStep["activity"]>;
              affinityBranch?: { branch: string; repo: string };
              modelGroup?: string;
              access?: {
                resources?: Array<string>;
                services: Array<string>;
                tasks?: { read: Array<string>; write: Array<string> };
              };
              endStates: Array<string>;
              id: string;
              inputsSettledBy?: Array<string>;
              kind: "code" | "agent" | "workflow";
              machine?: {
                command: Array<string>;
                cpus: number;
                filesystems: Array<{
                  filesystem: string;
                  path: string;
                  readOnly?: boolean;
                }>;
                gitMirrors?: string;
                image: string;
                memoryGib: number;
                module?: string;
                most?: number;
                network:
                  | { kind: "none" }
                  | { kind: "internet" }
                  | {
                      addresses: Array<string>;
                      kind: "addresses";
                      ports?: Array<number>;
                    };
                timeoutSeconds: number;
              };
              retention?: { days?: number; keepAtLeastRuns?: number };
              retries?: { delayMs: number; giveUp: string; limit: number };
              syncs?: string;
              workflow?: {
                collect?: { endState: string; into: string };
                each?: string;
                name: string;
                returns?: Array<string>;
              };
            }>;
          };
          workflow: string;
        },
        null | {
          counts: {
            budgets: {
              agents: { inUse: number; limit: number };
              cpu: { inUse: number; limit: number };
            };
            ends: Array<{ end: string; tasks: number }>;
            lines: Array<{ line: string; tasks: number }>;
            manual?: Array<{ step: string; tasks: number }>;
            runLimit: {
              inProgress: number;
              limit: number | null;
              overridden: boolean;
              per: { field: string; limit: number } | null;
            };
            steps: Array<{ step: string; tasks: number }>;
          };
          package?: { name: string; repository?: string; version: string };
          version: string;
        },
        Name
      >;
      register: FunctionReference<
        "mutation",
        "internal",
        {
          graph: {
            budgets: { agents: number; cpu: number };
            title?: string;
            description?: string;
            endStates: Array<string>;
            events: Array<
              | { id: string; kind: "task"; source?: { resource: string; eventTypes: Array<string> } }
              | { field: string; id: string; kind: "change"; resumes?: string }
              | {
                  everyMs: number;
                  fields?: any;
                  fieldsProblem?: string;
                  id: string;
                  kind: "timer";
                }
              | { id: string; kind: "request"; source?: { resource: string; eventTypes: Array<string> } }
              | { id: string; key: string; kind: "list"; leftAs: string }
            >;
            inProgress?: { limit: number; per?: string };
            keepWarm?: { kind: "idle"; seconds: number } | { kind: "always" };
            lines: Array<{
              guard?: string;
              from:
                | { event: string }
                | { endState: string; step: string }
                | { end: string };
              id: string;
              limit?: { giveUp: string; times: number };
              to: { step: string } | { end: string };
            }>;
            modelGroups?: NonNullable<import("../../src/graph").WorkflowGraph["modelGroups"]>;
            name: string;
            resources?: Record<
              string,
              { permissions?: Array<string>; provider: string; type: string }
            >;
            retention?: { days?: number; keepAtLeastRuns?: number };
            steps: Array<{
              activity?: NonNullable<import("../../src/graph").GraphStep["activity"]>;
              affinityBranch?: { branch: string; repo: string };
              modelGroup?: string;
              access?: {
                resources?: Array<string>;
                services: Array<string>;
                tasks?: { read: Array<string>; write: Array<string> };
              };
              endStates: Array<string>;
              id: string;
              inputsSettledBy?: Array<string>;
              kind: "code" | "agent" | "workflow";
              machine?: {
                command: Array<string>;
                cpus: number;
                filesystems: Array<{
                  filesystem: string;
                  path: string;
                  readOnly?: boolean;
                }>;
                gitMirrors?: string;
                image: string;
                memoryGib: number;
                module?: string;
                most?: number;
                network:
                  | { kind: "none" }
                  | { kind: "internet" }
                  | {
                      addresses: Array<string>;
                      kind: "addresses";
                      ports?: Array<number>;
                    };
                timeoutSeconds: number;
              };
              retention?: { days?: number; keepAtLeastRuns?: number };
              retries?: { delayMs: number; giveUp: string; limit: number };
              syncs?: string;
              workflow?: {
                collect?: { endState: string; into: string };
                each?: string;
                name: string;
                returns?: Array<string>;
              };
            }>;
          };
          hooks?: {
            startSubWorkflowTasks: string;
            subWorkflowTaskEnded: string;
            timerTurnDue?: string;
            emitStepTelemetry?: string;
            releaseFiles?: string;
            admitPoolWork?: string;
          };
          package?: { name: string; repository?: string; version: string };
          review?: { step: string; revision: string; approval: string; rejection: string; failure: string };
          paused?: boolean;
        },
        null,
        Name
      >;
      registrationSummary: FunctionReference<
        "query",
        "internal",
        { workflow: string },
        null | {
          budgets: { agents: number; cpu: number };
          graphHash: string;
          package?: { name: string; repository?: string; version: string };
          paused: boolean;
        },
        Name
      >;
      remove: FunctionReference<
        "mutation",
        "internal",
        { workflow: string },
        null,
        Name
      >;
      setBudgets: FunctionReference<
        "mutation",
        "internal",
        { budgets: { agents: number; cpu: number }; workflow: string },
        null,
        Name
      >;
      setPaused: FunctionReference<
        "mutation",
        "internal",
        { paused: boolean; workflow: string },
        null,
        Name
      >;
      setRunLimit: FunctionReference<
        "mutation",
        "internal",
        { limit: number | null; workflow: string },
        null,
        Name
      >;
    };
  };
