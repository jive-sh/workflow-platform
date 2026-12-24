import {
  createFunctionHandle, internalActionGeneric, internalMutationGeneric, internalQueryGeneric, makeFunctionReference,
  type FunctionHandle, type GenericMutationCtx, type GenericQueryCtx,
} from "convex/server"
import { compareValues, v } from "convex/values"
import { boundMachines, type LauncherComponent, type BoundMachine, type ComputeLauncherInput, type CreateWorker, type ExistingWorker, type WorkerCapability } from "./bindings"
import { workerNameOf } from "./command"
import { MACHINE_BATCH } from "./machine"
import { RESULT_GRACE_MS, matchesAssignment, type Launch, type LauncherModel } from "./tables"

export type { ComputeLauncherInput, WorkerCapability, WorkerRequest } from "./bindings"

const continuation = {
  workflow: v.string(), after: v.optional(v.string()), refreshOnly: v.optional(v.boolean()),
  // Re-read all reservations before starting. Stop this turn if the last batch was rejected.
  startsAfter: v.optional(v.number()),
}
// The live reservation array crosses a Convex component boundary.
const MAX_RESERVATIONS = 8192

type Mutation = GenericMutationCtx<LauncherModel>
type Query = GenericQueryCtx<LauncherModel>
const launches = async (ctx: Query) => [
  ...await ctx.db.query("computeLaunches").withIndex("by_state", (q) => q.eq("state", "starting")).collect(),
  ...await ctx.db.query("computeLaunches").withIndex("by_state", (q) => q.eq("state", "running")).collect(),
]
const find = (ctx: Query, worker: string) =>
  ctx.db.query("computeLaunches").withIndex("by_worker", (q) => q.eq("worker", worker)).unique()

const WAKE_INTERVAL_MS = 60_000
const scheduleWake = async (ctx: Mutation, module: string) => {
  const generation = crypto.randomUUID()
  const job = await ctx.scheduler.runAfter(WAKE_INTERVAL_MS, makeFunctionReference<"mutation">(`${module}:wake`), { generation })
  return { module, generation, job }
}

/** Call in the installation's activation transaction after binding resources and registering the workflows. */
export async function activateComputeScheduler(ctx: Mutation, { module }: { module: string }) {
  const schedule = await ctx.db.query("computeSchedules").withIndex("by_module", (q) => q.eq("module", module)).unique()
  if (schedule) {
    const job = await ctx.db.system.get(schedule.job)
    if (job?.state.kind === "pending" || job?.state.kind === "inProgress") return
    await ctx.db.replace(schedule._id, await scheduleWake(ctx, module))
  } else {
    await ctx.db.insert("computeSchedules", await scheduleWake(ctx, module))
  }
}

/**
 * The organization exports these six functions from its existing internal launcher module.
 * Reservations and scheduled work commit together. Provider actions run outside the transaction.
 */
export function computeLauncherFunctions(input: ComputeLauncherInput) {
  const { organization, mount, workerScopedPool } = input
  if (workerScopedPool !== undefined && (!workerScopedPool.trim() || /[/*]/.test(workerScopedPool))) throw new Error("invalid worker pool scope")
  const inScope = (id: string) => workerScopedPool === undefined || (id.startsWith(workerScopedPool + "/") && /^[^/*]+\/[^/*]+$/.test(id))
  const installed = new Map(input.workflows.map((definition) => [definition.name, definition]))
  const declared = input.workflows.filter((definition) => definition.graph.steps.some((step) => step.machine !== undefined))
  for (const definition of declared) {
    if (!input.components[definition.name]) throw new Error(`no installed workflow component for ${definition.name}`)
  }
  const launch = makeFunctionReference<"action">(`${input.module}:launch`)
  const claim = makeFunctionReference<"mutation">(`${input.module}:claim`)
  const settle = makeFunctionReference<"mutation">(`${input.module}:settle`)
  const launched = makeFunctionReference<"query">(`${input.module}:launched`)
  const workerAction = makeFunctionReference<"action">(`${input.module}:worker`)

  // A sibling declaration may still grant this pool. Only the original name and
  // step can authorize a receipt. Filesystem and queue admission apply to new work.
  const workerOperation = async (ctx: Mutation, row: Launch, operation: "getBound" | "removeBound") => {
    const { workflow, step, resource, receipt } = row
    if (!workflow || !step || !resource || !receipt || row.assignment?.mount !== mount || row.awaitingCreate
      || row.cleanupUnconfirmed || !inScope(row.worker) || receipt.organization !== organization) return null
    if (row.state === "ended" && (operation === "removeBound" || row.result?.startsWith("not started:")
      || Date.now() >= row.deadline + RESULT_GRACE_MS)) return null
    const graph = installed.get(workflow)?.graph
    const declared = graph?.resources?.[resource]
    if (!declared || declared.provider !== "compute" || declared.type !== "worker" || !declared.permissions?.includes("run")
      || !graph?.steps.some((entry) => entry.id === step && entry.machine && entry.access?.resources?.includes(resource))) return null
    const requirement = (await input.resources.requirementsFor(ctx, workflow)).find((entry) => entry.name === resource)
    if (requirement?.status !== "bound") return null
    const { binding } = requirement
    if (binding.provider !== declared.provider || binding.type !== declared.type
      || binding.connection !== `${mount}:${row.connection}` || binding.instance !== receipt.pool) return null
    const capability = await input.resources.workerCapability(ctx, { workflow, step, resource, binding, permission: "run" })
    if (!capability || capability.caller.organization !== organization || capability.caller.holder !== row.holder) return null
    const handle = await createFunctionHandle(capability.workers[operation])
    return handle === receipt[operation] ? handle : null
  }

  const resolve = async (ctx: Mutation, workflow: string) => {
    const definition = installed.get(workflow)
    const component = input.components[workflow] as LauncherComponent | undefined
    if (!definition || !component) return null
    const registered = await ctx.runQuery(component.workflows.get, { workflow })
    if (!registered) return null
    const machines = await boundMachines({
      definition, registered, mount, workerScopedPool,
      // The app verifies that this installation and pool are active on each read.
      requirements: await input.resources.requirementsFor(ctx, workflow),
      holdAgents: definition.graph.steps.some((step) => step.kind === "agent") && (await input.readSpendingLimit(ctx)).holds,
      modelAvailable: async (names, bound) => (await input.resources.firstAvailableModel(ctx, workflow, names, bound)) !== null,
      modelChoiceAvailable: async (group, bound) => input.resources.modelChoiceAvailable?.(ctx, workflow, group, bound) ?? false,
    })
    const capabilities = new Map<string, WorkerCapability>()
    for (const [step, machine] of machines.byStep) {
      const capability = await input.resources.workerCapability(ctx, {
        workflow, step, resource: machine.resource, permission: "run", binding: machine.binding,
      })
      if (!capability || capability.caller.organization !== organization || !capability.caller.holder.trim()) continue
      capabilities.set(step, capability)
    }
    const available = machines.available.map((one) => ({ ...one, steps: one.steps.filter((step) => capabilities.has(step)) }))
    return { component, available, byStep: machines.byStep, capabilities }
  }

  return {
    wake: internalMutationGeneric({
      args: { generation: v.string() },
      handler: async (ctx: Mutation, { generation }) => {
        const schedule = await ctx.db.query("computeSchedules").withIndex("by_module", (q) => q.eq("module", input.module)).unique()
        if (schedule?.generation !== generation) return
        // Advance the generation and enqueue the turn atomically. A failed action cannot stop the clock.
        await ctx.db.replace(schedule._id, await scheduleWake(ctx, input.module))
        await ctx.scheduler.runAfter(0, launch, {})
      },
    }),

    launch: internalActionGeneric({
      args: { resume: v.optional(v.object(continuation)) },
      handler: async (ctx, { resume }) => {
        const workflows: string[] = resume ? [resume.workflow] : await ctx.runQuery(launched, {})
        const turns = []
        for (const workflow of workflows) {
          const page = resume ?? { workflow }
          try {
            turns.push(await ctx.runMutation(claim, page))
          } catch {
            // A failed claim rolls back scheduled cleanup too. A broken fallback is local to this workflow.
            try {
              await ctx.runMutation(claim, { workflow, after: resume?.after, refreshOnly: true })
              turns.push({ workflow, status: "claim failed" })
            } catch {
              turns.push({ workflow, status: "claim and refresh failed" })
            }
          }
        }
        return turns
      },
    }),

    launched: internalQueryGeneric({
      args: { worker: v.optional(v.string()), active: v.optional(v.boolean()) },
      handler: async (ctx: Query, { worker, active }) => {
        if (active) return launches(ctx)
        if (worker !== undefined) return find(ctx, worker)
        // An installation removed since the last turn still owns every machine it started.
        const names = new Set<string>(declared.map((definition) => definition.name))
        for (const state of ["starting", "running"] as const) {
          let last: string | null | undefined
          for (;;) {
            const row: Launch | null = await ctx.db.query("computeLaunches").withIndex("by_state_workflow", (q) =>
              last === undefined ? q.eq("state", state) : q.eq("state", state).gt("workflow", last))
              .filter((q) => q.neq(q.field("receipt"), undefined)).first()
            if (!row) break
            if (row.workflow !== null) names.add(row.workflow)
            last = row.workflow
          }
        }
        return [...names]
      },
    }),

    claim: internalMutationGeneric({
      args: {
        ...continuation, beforeCreate: v.optional(v.string()),
        beforeWorkerAction: v.optional(v.object({
          launch: v.id("computeLaunches"), operation: v.union(v.literal("getBound"), v.literal("removeBound")),
        })),
      },
      handler: async (ctx: Mutation, { workflow, refreshOnly, after, startsAfter, beforeCreate, beforeWorkerAction }) => {
        if (beforeWorkerAction) {
          const row = await ctx.db.get(beforeWorkerAction.launch)
          if (!row || row.workflow !== workflow) return null
          return workerOperation(ctx, row, beforeWorkerAction.operation)
        }
        const now = Date.now()
        const reservation = beforeCreate === undefined ? null : await find(ctx, beforeCreate)
        if (beforeCreate !== undefined) {
          const row = reservation
          if (!row?.awaitingCreate) return null
          if (row.state !== "starting" || row.draining || row.result !== undefined || now >= row.deadline
            || row.workflow !== workflow || row.receipt?.organization !== organization
            || row.assignment?.mount !== mount || !inScope(row.worker)) return false
        }
        const starting = startsAfter !== undefined || reservation !== null
        // Refresh pages only read their own IDs. The worker key stays stable across starting -> running.
        // Admission needs the complete set of reservations.
        const limit = starting ? MAX_RESERVATIONS : MACHINE_BATCH
        const active: Launch[] = []
        for (const state of ["starting", "running"] as const) {
          active.push(...await ctx.db.query("computeLaunches").withIndex("by_workflow_state_worker", (q) => {
            const prefix = q.eq("workflow", workflow).eq("state", state)
            return after === undefined ? prefix : prefix.gt("worker", after)
          }).take(limit + 1))
        }
        active.sort((a, b) => compareValues(a.worker, b.worker))
        const moreRows = active.length > limit
        if (starting && moreRows) throw new Error("Too many reservations for one component call")
        active.length = Math.min(active.length, limit)
        const refreshPage = !starting && (moreRows || after !== undefined)
        // An unexpected live row without a receipt fences this workflow until
        // cutover completes. It never enters demand, dispatch or refresh.
        const live = active.filter((row) => row.receipt && inScope(row.worker))
        const fenced = live.length !== active.length
        const starts: Array<BoundMachine & { step: string; identity: string; capability: WorkerCapability }> = []
        let moreStarts = false
        let drain: string[] = []
        if (!refreshOnly && (!fenced || live.length > 0)) {
          const current = await resolve(ctx, workflow)
          if (current) {
            const { component, available, byStep, capabilities } = current
            const currentAssignment = (row: Launch) => !!row.step && row.receipt?.organization === organization
              && capabilities.get(row.step)?.caller.holder === row.holder && matchesAssignment(row, mount, byStep.get(row.step))
            if (reservation) {
              if (!currentAssignment(reservation)) return false
              live.sort((a, b) => a._creationTime - b._creationTime || compareValues(a.worker, b.worker))
            }
            const demand = await ctx.runMutation(component.worker.machineDemand, {
              ...(reservation ? { confirm: reservation.worker } : {}),
              workflow, available: fenced || refreshPage ? [] : available, refreshOnly: refreshPage,
              live: live.map((row) => ({
                worker: row.worker, resource: row.resource ?? "", ...(row.step === undefined ? {} : { step: row.step }),
                ...(reservation && row.awaitingCreate ? { proposed: true } : {}),
                draining: !!row.draining || !currentAssignment(row),
              })),
            })
            if (reservation) {
              if (!reservation.step || demand.start[0] !== reservation.step) return false
              const { workers } = capabilities.get(reservation.step)!
              if (!reservation.receipt || reservation.receipt.getBound !== await createFunctionHandle(workers.getBound)
                || reservation.receipt.removeBound !== await createFunctionHandle(workers.removeBound)) return false
              const createBound = await createFunctionHandle(workers.createBound)
              await ctx.db.patch(reservation._id, { awaitingCreate: undefined })
              return { createBound }
            }
            // A retry page has no starts or drain decisions. Resume with a bounded
            // refresh, even when this page was reached from a start continuation.
            if (demand.more && !demand.start.length) {
              await ctx.scheduler.runAfter(0, launch, { resume: { workflow } })
              return { workflow, started: [], drain: [], refreshed: 0 }
            }
            for (const step of demand.start) starts.push({ ...byStep.get(step)!, step, capability: capabilities.get(step)! })
            moreStarts = demand.more
            drain = demand.drain
          }
        }
        if (reservation) return false
        let refreshed = 0
        const drainingWorkers = new Set(drain)
        // After the paged refresh, only the full admission pass knows which
        // idle workers are surplus. Mark one batch and recompute any remainder.
        const targets = starting ? live.filter((row) => !row.draining && drainingWorkers.has(row.worker)) : live
        if (targets.length > MACHINE_BATCH) await ctx.scheduler.runAfter(0, launch, { resume: { workflow, startsAfter: 0 } })
        for (const row of targets.slice(0, MACHINE_BATCH)) {
          if (row.cleanupUnconfirmed && now < row.deadline) continue
          const job = row.job && await ctx.db.system.get(row.job)
          const draining = row.draining || drainingWorkers.has(row.worker) || now >= row.deadline
          if (job?.state.kind === "pending" || job?.state.kind === "inProgress") {
            if (draining && !row.draining) await ctx.db.patch(row._id, { draining: true })
            continue
          }
          const next = await ctx.scheduler.runAfter(0, workerAction, { worker: row.worker, operation: "refresh" })
          await ctx.db.patch(row._id, { job: next, ...(draining ? { draining: true } : {}) })
          refreshed++
        }
        if (moreRows) {
          await ctx.scheduler.runAfter(0, launch, { resume: { workflow, after: active.at(-1)!.worker, refreshOnly: !!refreshOnly } })
        } else if (refreshPage && !refreshOnly) {
          await ctx.scheduler.runAfter(0, launch, { resume: { workflow, startsAfter: 0 } })
        }
        if (startsAfter !== undefined && live.length < startsAfter) return { workflow, status: "capacity changed" }
        const started: string[] = []
        for (const { resource, step, pool, connection, machine, module, identity, capability } of starts) {
          if (live.length + started.length >= MAX_RESERVATIONS) break
          const name = workerNameOf({ workflow, unique: crypto.randomUUID() })
          const worker = `${pool}/${name}`
          if (await find(ctx, worker)) throw new Error("machine identifier already claimed")
          const { caller, workers } = capability
          const receipt = {
            organization: caller.organization, pool,
            getBound: await createFunctionHandle(workers.getBound), removeBound: await createFunctionHandle(workers.removeBound),
          }
          const job = await ctx.scheduler.runAfter(0, workerAction, { worker, operation: "start" })
          await ctx.db.insert("computeLaunches", {
            workflow, resource, step, receipt, assignment: { mount, module, machine, identity },
            worker, connection, holder: caller.holder, job, awaitingCreate: true, state: "starting", startedAt: now, deadline: now + machine.timeoutSeconds * 1000,
          })
          started.push(worker)
        }
        if (moreStarts && started.length && targets.length <= MACHINE_BATCH) {
          await ctx.scheduler.runAfter(0, launch, { resume: { workflow, startsAfter: live.length + started.length } })
        }
        return { workflow, started, drain, refreshed }
      },
    }),

    worker: internalActionGeneric({
      args: { worker: v.string(), operation: v.optional(v.union(v.literal("start"), v.literal("refresh"))) },
      handler: async (ctx, { worker, operation }) => {
        if (!inScope(worker)) return { status: "refused", reason: "worker outside connector scope" }
        const row: Launch | null = await ctx.runQuery(launched, { worker })
        if (!row) return { status: "missing" }
        const { connection, holder, workflow, resource, deadline, receipt } = row
        if (!receipt || !workflow || !resource) return { status: "refused", reason: "missing workflow worker receipt" }
        if (receipt.organization !== organization || (row.assignment && row.assignment.mount !== mount)) {
          return { status: "refused", reason: "receipt belongs to another installation" }
        }
        const caller = { holder, organization: receipt.organization }
        const id = receipt.pool
        const name = worker.slice(id.length + 1)
        if (!id || !name || worker !== `${id}/${name}` || /[/*]/.test(id) || /[/*]/.test(name)) return { status: "refused", reason: "invalid worker receipt" }
        const lookup = { connection, caller, id, worker }
        if (!operation && row.state === "ended" && (row.result?.startsWith("not started:") || Date.now() >= deadline + RESULT_GRACE_MS)) return { status: "missing" }
        if (operation && row.state === "ended") return { status: "ended" }
        if (operation === "start" && !row.awaitingCreate) return { status: "already dispatched" }
        if (operation === "start" && !row.draining && Date.now() < deadline) {
          const { assignment, step } = row
          if (!assignment || !step
            || assignment.machine.filesystems.some((entry) => !inScope(entry.filesystem))) throw new Error("worker does not match claim")
          const issuer = input.organizationIssuer()
          const url = process.env["CONVEX_CLOUD_URL"]
          if (!issuer || !url) throw new Error("missing organization addresses")
          const token = await input.signWorkerToken({ issuer, signingKey: input.signingKey(), organization, worker, workflow, expiresAt: deadline, now: Date.now() })
          const environment = {
            JIVE_ORGANIZATION_URL: url, JIVE_ORGANIZATION_SITE_URL: issuer, JIVE_WORKER_MODULE: input.workerModule,
            JIVE_WORKER_TOKEN: token, JIVE_WORKER_ID: worker, JIVE_WORKFLOW: workflow, JIVE_WORKFLOW_MODULE: assignment.module,
            JIVE_COMPUTE_RESOURCE: resource, JIVE_COMPUTE_STEP: step,
          }
          const spec = { ...assignment.machine, pool: id, name, environment }
          // This is the last database transaction before the external action. Never retry an ambiguous create.
          const allowed: { createBound: FunctionHandle<"action", CreateWorker> } | false | null =
            await ctx.runMutation(claim, { workflow, beforeCreate: worker }).catch(() => false)
          // A concurrent dispatch consumed the reservation. It alone owns settlement.
          if (allowed === null) return { status: "already dispatched" }
          if (!allowed || Date.now() >= deadline) {
            await ctx.runMutation(settle, {
              worker, result: "not started: assignment unavailable", exitCode: null, ended: true, pendingOnly: !allowed,
            })
            return { status: "refused" }
          }
          const answer = await ctx.runAction(allowed.createBound, { connection, caller, id, spec })
          if (answer.status === "ready" && (answer.resource.id !== worker || answer.resource.pool !== id)) {
            await ctx.runMutation(settle, { worker, result: "worker receipt mismatch", ended: false })
            return { status: "refused", reason: "unexpected provider worker" }
          }
          if (answer.status !== "ready" && answer.status !== "inProgress") {
            await ctx.runMutation(settle, { worker, result: `not started: ${answer.reason ?? answer.status}`, exitCode: null, ended: true })
          }
          return { status: answer.status }
        }
        if (row.awaitingCreate) {
          if (operation) await ctx.runMutation(settle, { worker, result: "not started: dispatch interrupted", ended: true, pendingOnly: true })
          return { status: "missing" }
        }
        const authorize = (operation: "getBound" | "removeBound"): Promise<FunctionHandle<"action", ExistingWorker> | null> =>
          ctx.runMutation(claim, { workflow, beforeWorkerAction: { launch: row._id, operation } })
        const delegateCleanup = async () => {
          if (row.state !== "ended") await ctx.runMutation(settle, { worker, ended: false, cleanupUnconfirmed: true })
          return { status: "refused", reason: "worker permission unavailable" }
        }
        if (row.cleanupUnconfirmed) return delegateCleanup()
        const getBound = await authorize("getBound")
        if (!getBound) return delegateCleanup()
        const answer = await ctx.runAction(getBound, lookup).catch((error: unknown) => {
          if (!operation || (!row.draining && Date.now() < deadline)) throw error
          // A broken result read must not prevent deletion after expiry or drain.
          return { status: "unavailable" }
        })
        if (answer.status === "found" && (answer.resource.id !== worker || answer.resource.pool !== id)) {
          return { status: "refused", reason: "unexpected provider worker" }
        }
        if (answer.status === "refused") return delegateCleanup()
        if (!operation) return answer
        if (answer.status === "missing") {
          await ctx.runMutation(settle, { worker, result: "missing at the connector", exitCode: null, ended: true })
          return answer
        }
        const state = answer.status === "found" ? answer.resource.state : undefined
        const terminal = state === "succeeded" || state === "failed" || state === "timedOut"
        if (terminal || row.draining || Date.now() >= deadline) {
          const result = terminal ? state : Date.now() >= deadline ? "past its deadline" : "removed"
          if (terminal) await ctx.runMutation(settle, { worker, result, exitCode: answer.resource.exitCode, ended: false })
          // Reading a result may span a rebind. Check the named permission again before deletion.
          const removeBound = await authorize("removeBound")
          if (!removeBound) return delegateCleanup()
          const removed = await ctx.runAction(removeBound, lookup)
          if (removed.status === "refused") return delegateCleanup()
          if (removed.status === "removed" || removed.status === "missing") {
            await ctx.runMutation(settle, { worker, result, exitCode: terminal ? answer.resource.exitCode : null, ended: true })
          }
          return removed
        }
        if (state === "running") await ctx.runMutation(settle, { worker, ended: false })
        return { status: answer.status }
      },
    }),

    settle: internalMutationGeneric({
      args: {
        worker: v.string(), result: v.optional(v.string()), exitCode: v.optional(v.union(v.number(), v.null())),
        ended: v.boolean(), pendingOnly: v.optional(v.boolean()), cleanupUnconfirmed: v.optional(v.boolean()),
      },
      handler: async (ctx: Mutation, args) => {
        if (!inScope(args.worker)) return
        const row = await find(ctx, args.worker)
        if (!row?.receipt || row.state === "ended" || (args.pendingOnly && !row.awaitingCreate)) return
        if (args.cleanupUnconfirmed || row.cleanupUnconfirmed) {
          // Retain the reservation and keep acquired-run authentication valid until
          // token expiry. Neither refusal nor expiry proves the worker was deleted.
          const now = Date.now()
          await ctx.db.patch(row._id, {
            draining: true, cleanupUnconfirmed: true,
            ...(now >= row.deadline ? {
              state: "ended" as const, endedAt: now,
              result: row.result ?? "expired with connector cleanup unconfirmed", exitCode: row.exitCode ?? null,
            } : {}),
          })
          return
        }
        if (args.result === undefined) {
          if (row.state === "starting") await ctx.db.patch(row._id, { state: "running" })
          return
        }
        await ctx.db.patch(row._id, {
          ...(args.ended ? {
            state: "ended", endedAt: Date.now(), awaitingCreate: undefined,
          } : { draining: true }),
          ...(row.result === undefined ? { result: args.result, exitCode: args.exitCode ?? null } : {}),
        })
      },
    }),
  }
}
