import {
  createFunctionHandle, internalActionGeneric, internalMutationGeneric, internalQueryGeneric, makeFunctionReference,
  type GenericMutationCtx, type GenericQueryCtx,
} from "convex/server"
import { compareValues, v } from "convex/values"
import { boundMachines, type LauncherComponent, type BoundMachine, type ComputeLauncherInput, type ComputeProvider, type Grant } from "./bindings"
import { workerNameOf } from "./command"
import { CHECK_HOLDER, MACHINE_BATCH } from "./machine"
import { computeWorkerGrants, MAX_COMPUTE_GRANTS, RESULT_GRACE_MS, matchesAssignment, type Launch, type LauncherModel } from "./tables"

export type { ComputeLauncherInput } from "./bindings"

const continuation = {
  workflow: v.union(v.string(), v.null()), after: v.optional(v.string()), refreshOnly: v.optional(v.boolean()),
  // Re-read all reservations before starting. Stop this turn if the last batch was rejected.
  startsAfter: v.optional(v.number()),
}
const operation = v.object({
  get: v.function({ fnType: "action" }),
  remove: v.function({ fnType: "action" }),
  start: v.optional(v.object({
    create: v.function({ fnType: "action" }), pool: v.string(), name: v.string(),
  })),
})
const checkArgs = { pool: v.string(), connection: v.optional(v.string()) }

type Mutation = GenericMutationCtx<LauncherModel>
type Query = GenericQueryCtx<LauncherModel>
const launches = async (ctx: Query) => [
  ...await ctx.db.query("computeLaunches").withIndex("by_state", (q) => q.eq("state", "starting")).collect(),
  ...await ctx.db.query("computeLaunches").withIndex("by_state", (q) => q.eq("state", "running")).collect(),
]
const find = (ctx: Query, worker: string) =>
  ctx.db.query("computeLaunches").withIndex("by_worker", (q) => q.eq("worker", worker)).unique()

/**
 * The organization exports these six functions from its existing internal launcher module.
 * Claims, grants and scheduled work commit together. Provider actions run outside the transaction.
 */
export function computeLauncherFunctions(input: ComputeLauncherInput) {
  const { organization, mount, workerScopedPool } = input
  if (workerScopedPool !== undefined && (!workerScopedPool.trim() || /[/*]/.test(workerScopedPool))) throw new Error("invalid worker pool scope")
  const inScope = (id: string) => workerScopedPool === undefined || (id.startsWith(workerScopedPool + "/") && /^[^/*]+\/[^/*]+$/.test(id))
  const provider = input.components[mount] as ComputeProvider | undefined
  if (!provider) throw new Error(`no compute component at ${mount}`)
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
    })
    return { component, ...machines }
  }

  return {
    launch: internalActionGeneric({
      args: { resume: v.optional(v.object(continuation)) },
      handler: async (ctx, { resume }) => {
        const workflows: Array<string | null> = resume ? [resume.workflow] : await ctx.runQuery(launched, {})
        const turns = []
        for (const workflow of workflows) {
          const page = resume ?? { workflow }
          try {
            turns.push(await ctx.runMutation(claim, page))
          } catch {
            // Failed grants roll back scheduled cleanup too. A broken fallback is local to this workflow.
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

    check: internalActionGeneric({
      args: checkArgs,
      handler: (ctx, check) => ctx.runMutation(claim, { workflow: null, check }),
    }),

    launched: internalQueryGeneric({
      args: { worker: v.optional(v.string()), active: v.optional(v.boolean()) },
      handler: async (ctx: Query, { worker, active }) => {
        if (active) return launches(ctx)
        if (worker !== undefined) return find(ctx, worker)
        // An installation removed since the last turn still owns every machine it started.
        const names = new Set<string | null>(declared.map((definition) => definition.name))
        for (const state of ["starting", "running"] as const) {
          let last: string | null | undefined
          for (;;) {
            const row: Launch | null = await ctx.db.query("computeLaunches").withIndex("by_state_workflow", (q) =>
              last === undefined ? q.eq("state", state) : q.eq("state", state).gt("workflow", last)).first()
            if (!row) break
            names.add(row.workflow)
            last = row.workflow
          }
        }
        return [...names]
      },
    }),

    claim: internalMutationGeneric({
      args: { ...continuation, check: v.optional(v.object(checkArgs)), beforeCreate: v.optional(v.string()) },
      handler: async (ctx: Mutation, { workflow, check, refreshOnly, after, startsAfter, beforeCreate }) => {
        const now = Date.now()
        const holder = workflow === null ? CHECK_HOLDER : input.workflowHolder(workflow)
        const reservation = beforeCreate === undefined ? null : await find(ctx, beforeCreate)
        if (beforeCreate !== undefined) {
          const row = reservation
          if (!row?.awaitingCreate) return null
          if (row.state !== "starting" || row.draining || row.result !== undefined || now >= row.deadline
            || row.workflow !== workflow || row.holder !== holder || row.assignment?.mount !== mount || !inScope(row.worker)) return false
          if (workflow === null) {
            if (!(await input.inventory.connections(ctx)).some((one) => one.connection === `${mount}:${row.connection}`)) return false
            await ctx.db.patch(row._id, { awaitingCreate: undefined })
            return true
          }
        }
        const starting = startsAfter !== undefined || check !== undefined || reservation !== null
        // Refresh pages only read their own IDs. The worker key stays stable across starting -> running.
        // Starts need the complete set for admission and the connector's single replacement grant array.
        const limit = starting ? MAX_COMPUTE_GRANTS : MACHINE_BATCH
        const active: Launch[] = []
        for (const state of ["starting", "running"] as const) {
          active.push(...await ctx.db.query("computeLaunches").withIndex("by_workflow_state_worker", (q) => {
            const prefix = q.eq("workflow", workflow).eq("state", state)
            return after === undefined ? prefix : prefix.gt("worker", after)
          }).take(limit + 1))
        }
        active.sort((a, b) => compareValues(a.worker, b.worker))
        const moreRows = active.length > limit
        if (starting && moreRows) throw new Error("Too many reservations for one connector grant list")
        active.length = Math.min(active.length, limit)
        const refreshPage = !starting && (moreRows || after !== undefined)
        const live = active.filter((row) => inScope(row.worker))
        // Replacing a holder's grants would also revoke cleanup access for its foreign workers.
        const foreign = active.filter((row) => !inScope(row.worker))
        const boundPools = new Map<string, Set<string>>()
        const starts: Array<BoundMachine & { step?: string; identity?: string }> = []
        let moreStarts = false
        let drain: string[] = []
        if (check) {
          if (workflow !== null || !check.pool || check.pool === "*" || check.pool.includes("/")) throw new Error("invalid check pool or workflow")
          if (workerScopedPool !== undefined && check.pool !== workerScopedPool) return { status: "refused", reason: "pool outside connector scope" }
          const connections = (await input.inventory.connections(ctx)).filter((one) => one.connection.startsWith(mount + ":")).map((one) => one.connection.slice(mount.length + 1))
          const connection = check.connection === undefined ? (connections.length === 1 ? connections[0] : undefined) : connections.find((id) => id === check.connection)
          if (!connection) return { status: "refused", reason: "name one of the organization's compute connections" }
          if (foreign.some((row) => row.connection === connection)) return { status: "refused", reason: "another pool still has active workers" }
          starts.push({
            resource: "", module: "", pool: check.pool, connection,
            machine: { image: "alpine:3.20", command: ["sh", "-c", "echo jive compute check on $(uname -m), $(nproc) CPUs; date -u"],
              cpus: 1, memoryGib: 1, network: { kind: "none" }, filesystems: [], timeoutSeconds: 600 },
          })
        } else if (workflow !== null && !refreshOnly) {
          const current = await resolve(ctx, workflow)
          if (current) {
            const { component, available, byStep } = current
            for (const binding of byStep.values()) {
              const pools = boundPools.get(binding.connection) ?? new Set<string>()
              pools.add(binding.pool)
              boundPools.set(binding.connection, pools)
            }
            if (reservation) {
              if (!reservation.step || !matchesAssignment(reservation, mount, byStep.get(reservation.step))) return false
              live.sort((a, b) => a._creationTime - b._creationTime || compareValues(a.worker, b.worker))
            }
            const demand = await ctx.runMutation(component.worker.machineDemand, {
              ...(reservation ? { confirm: reservation.worker } : {}),
              workflow, available: foreign.length || refreshPage ? [] : available, refreshOnly: refreshPage,
              live: live.map((row) => ({
                worker: row.worker, resource: row.resource ?? "", ...(row.step === undefined ? {} : { step: row.step }),
                ...(reservation && row.awaitingCreate ? { proposed: true } : {}),
                draining: !!row.draining || !matchesAssignment(row, mount, row.step ? byStep.get(row.step) : undefined),
              })),
            })
            if (reservation) {
              if (demand.start[0] !== reservation.step) return false
              await ctx.db.patch(reservation._id, { awaitingCreate: undefined })
              return true
            }
            // A retry page has no starts or drain decisions. Resume with a bounded
            // refresh, even when this page was reached from a start continuation.
            if (demand.more && !demand.start.length) {
              await ctx.scheduler.runAfter(0, launch, { resume: { workflow } })
              return { workflow, started: [], drain: [], refreshed: 0 }
            }
            for (const step of demand.start) starts.push({ ...byStep.get(step)!, step })
            moreStarts = demand.more
            drain = demand.drain
          }
        }
        if (reservation) return false
        const get = await createFunctionHandle(provider.workers.get)
        const remove = await createFunctionHandle(provider.workers.remove)
        let refreshed = 0
        for (const row of starting ? [] : live) {
          const job = row.job && await ctx.db.system.get(row.job)
          if (job?.state.kind === "pending" || job?.state.kind === "inProgress") continue
          const draining = row.draining || drain.includes(row.worker) || now >= row.deadline
          const next = await ctx.scheduler.runAfter(0, workerAction, { worker: row.worker, operation: { get, remove } })
          await ctx.db.patch(row._id, { job: next, ...(draining ? { draining: true } : {}) })
          refreshed++
        }
        if (moreRows) {
          await ctx.scheduler.runAfter(0, launch, { resume: { workflow, after: active.at(-1)!.worker, refreshOnly: !!refreshOnly } })
        } else if (refreshPage && !refreshOnly && workflow !== null) {
          await ctx.scheduler.runAfter(0, launch, { resume: { workflow, startsAfter: 0 } })
        }
        if (startsAfter !== undefined && live.length < startsAfter) return { workflow, status: "capacity changed" }
        const started: string[] = []
        const grantsByConnection = new Map<string, Grant[]>()
        const changed = new Set<string>()
        for (const { resource, step, pool, connection, machine, module, identity } of starts) {
          // The next component call must also fit its live-reservation array.
          if (live.length + started.length >= MAX_COMPUTE_GRANTS) break
          let grants = grantsByConnection.get(connection)
          if (!grants) {
            const bound = workflow === null ? [] : await input.resources.grantsOn(ctx, { workflow, connection: `${mount}:${connection}` })
            grants = await computeWorkerGrants({
              db: ctx.db, workflow, holder, mount, connection, workerScopedPool, bound,
              pools: boundPools.get(connection) ?? [pool],
            })
            grantsByConnection.set(connection, grants)
          }
          const needsPool = !grants.some((grant) => grant.resourceType === "worker" && grant.instance === pool && grant.permission === "run")
          if (grants.length + (needsPool ? 2 : 1) > MAX_COMPUTE_GRANTS) continue
          const name = workerNameOf({ workflow: workflow ?? "check", unique: crypto.randomUUID() })
          const worker = `${pool}/${name}`
          if (await find(ctx, worker)) throw new Error("machine identifier already claimed")
          const create = await createFunctionHandle(provider.workers.create)
          const job = await ctx.scheduler.runAfter(0, workerAction, { worker, operation: { get, remove, start: { create, pool, name } } })
          await ctx.db.insert("computeLaunches", {
            workflow, resource: workflow === null ? null : resource, ...(step === undefined ? {} : { step }),
            assignment: { mount, module, machine, ...(identity === undefined ? {} : { identity }) },
            worker, connection, holder, job, awaitingCreate: true, state: "starting", startedAt: now, deadline: now + machine.timeoutSeconds * 1000,
          })
          started.push(worker)
          const run = (instance: string) => ({ resourceType: "worker", instance, permission: "run" })
          grants.unshift(...(needsPool ? [run(pool), run(worker)] : [run(worker)]))
          changed.add(connection)
        }
        for (const connection of changed) {
          const grants = grantsByConnection.get(connection)!
          await ctx.runMutation(provider.connection.allow, { organization, holder, connection, grants })
        }
        if (check && !started.length) return { status: "refused", reason: "no room for worker grants" }
        if (moreStarts && started.length) {
          await ctx.scheduler.runAfter(0, launch, { resume: { workflow, startsAfter: live.length + started.length } })
        }
        return check ? { status: "inProgress", worker: started[0] } : { workflow, started, drain, refreshed }
      },
    }),

    worker: internalActionGeneric({
      args: { worker: v.string(), operation: v.optional(operation) },
      handler: async (ctx, { worker, operation }) => {
        if (!inScope(worker)) return { status: "refused", reason: "worker outside connector scope" }
        const row: Launch | null = await ctx.runQuery(launched, { worker })
        if (!row) return { status: "missing" }
        const { connection, holder, workflow, resource, deadline } = row
        const caller = { holder, organization }
        const lookup = { connection, caller, id: worker }
        if (!operation && row.state === "ended" && Date.now() >= deadline + RESULT_GRACE_MS) return { status: "missing" }
        if (!operation) return ctx.runAction(await createFunctionHandle(provider.workers.get), lookup)
        if (row.state === "ended") return { status: "ended" }
        const start = operation.start
        if (start && !row.awaitingCreate) return { status: "already dispatched" }
        if (start && !row.draining && Date.now() < deadline) {
          const assignment = row.assignment
          if (!assignment || assignment.mount !== mount || worker !== `${start.pool}/${start.name}`
            || assignment.machine.filesystems.some((entry) => !inScope(entry.filesystem))) throw new Error("worker does not match claim")
          const environment: Record<string, string> = {}
          if (workflow !== null && resource !== null && row.step !== undefined) {
            const issuer = input.organizationIssuer()
            const url = process.env["CONVEX_CLOUD_URL"]
            if (!issuer || !url) throw new Error("missing organization addresses")
            const token = await input.signWorkerToken({ issuer, signingKey: input.signingKey(), organization, worker, workflow, expiresAt: deadline, now: Date.now() })
            Object.assign(environment, {
              JIVE_ORGANIZATION_URL: url, JIVE_ORGANIZATION_SITE_URL: issuer, JIVE_WORKER_MODULE: input.workerModule,
              JIVE_WORKER_TOKEN: token, JIVE_WORKER_ID: worker, JIVE_WORKFLOW: workflow, JIVE_WORKFLOW_MODULE: assignment.module,
              JIVE_COMPUTE_RESOURCE: resource, JIVE_COMPUTE_STEP: row.step,
            })
          }
          const spec = { ...assignment.machine, pool: start.pool, name: start.name, environment }
          // This is the last database transaction before the external action. Never retry an ambiguous create.
          const allowed = await ctx.runMutation(claim, { workflow, beforeCreate: worker }).catch(() => false)
          // A concurrent dispatch consumed the reservation. It alone owns settlement.
          if (allowed === null) return { status: "already dispatched" }
          if (allowed !== true || Date.now() >= deadline) {
            await ctx.runMutation(settle, {
              worker, result: "not started: assignment unavailable", exitCode: null, ended: true, pendingOnly: allowed !== true,
            })
            return { status: "refused" }
          }
          const answer = await ctx.runAction(start.create, { connection, caller, spec })
          if (answer.status !== "ready" && answer.status !== "inProgress") {
            await ctx.runMutation(settle, { worker, result: `not started: ${answer.reason ?? answer.status}`, exitCode: null, ended: true })
          }
          return { status: answer.status }
        }
        const answer = await ctx.runAction(operation.get, lookup).catch((error: unknown) => {
          if (!row.draining && Date.now() < deadline) throw error
          // A broken result read must not prevent deletion after expiry or drain.
          return { status: "unavailable" }
        })
        if (answer.status === "missing") {
          await ctx.runMutation(settle, { worker, result: "missing at the connector", exitCode: null, ended: true })
          return answer
        }
        const state = answer.status === "found" ? answer.resource.state : undefined
        const terminal = state === "succeeded" || state === "failed" || state === "timedOut"
        if (terminal || row.draining || Date.now() >= deadline) {
          const result = terminal ? state : Date.now() >= deadline ? "past its deadline" : "removed"
          if (terminal) await ctx.runMutation(settle, { worker, result, exitCode: answer.resource.exitCode, ended: false })
          const removed = await ctx.runAction(operation.remove, lookup)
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
      args: { worker: v.string(), result: v.optional(v.string()), exitCode: v.optional(v.union(v.number(), v.null())), ended: v.boolean(), pendingOnly: v.optional(v.boolean()) },
      handler: async (ctx: Mutation, args) => {
        if (!inScope(args.worker)) return
        const row = await find(ctx, args.worker)
        if (!row || row.state === "ended" || (args.pendingOnly && !row.awaitingCreate)) return
        if (args.result === undefined) {
          if (row.state === "starting") await ctx.db.patch(row._id, { state: "running" })
          return
        }
        await ctx.db.patch(row._id, {
          ...(args.ended ? {
            state: "ended", endedAt: Date.now(), awaitingCreate: undefined,
            resultPool: row.awaitingCreate || (row.result ?? args.result).startsWith("not started:")
              ? null : row.worker.slice(0, row.worker.indexOf("/")),
          } : { draining: true }),
          ...(row.result === undefined ? { result: args.result, exitCode: args.exitCode ?? null } : {}),
        })
        if (args.ended && row.workflow !== null) {
          await input.resources.reconcileGrants(ctx, { workflow: row.workflow, connection: `${mount}:${row.connection}` })
        }
      },
    }),
  }
}
