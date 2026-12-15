/** A worker's name in its pool: the workflow's name in the connector's spelling, then a unique part; at most 40 characters. */
export const workerNameOf = (input: { readonly workflow: string; readonly unique: string }): string => {
  const slug = input.workflow.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  const unique = input.unique.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16)
  const head = slug.slice(0, 40 - unique.length - 1).replace(/-+$/g, "")
  return head.length === 0 ? unique : `${head}-${unique}`
}

/** A package a machine may install: `name@version` or `@scope/name@version`, nothing a shell could read as more. */
const PACKAGE_SPEC = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@[0-9A-Za-z][0-9A-Za-z.+-]*$/

/** The platform's compute worker, inside the machine's install directory. */
export const COMPUTE_WORKER_ENTRY = "node_modules/@jive-sh/workflow-platform/worker/compute-worker.ts"

/** Recognize direct execution and the install script emitted below. Custom worker entry points may supply their own services. */
export function runsBundledWorker(command: ReadonlyArray<string>): boolean {
  const entry = (arg: string) => arg === COMPUTE_WORKER_ENTRY || arg.endsWith("/" + COMPUTE_WORKER_ENTRY)
    || arg === "@jive-sh/workflow-platform/worker/compute-worker.ts"
  const [executable = "", ...args] = command
  if (entry(executable)) return true
  if (/(^|\/)bun$/.test(executable)) return entry(args.find((arg) => arg !== "run" && !arg.startsWith("-")) ?? "")
  if (!/(^|\/)(ba)?sh$/.test(executable) || !/^-[a-z]*c$/.test(args[0] ?? "")) return false
  const last = args[1]?.trim().replace(/;$/, "").split(/[;\n]|&&/).at(-1)?.trim().split(/\s+/) ?? []
  if (last[0] === "exec") last.shift()
  return /(^|\/)bun$/.test(last[0] ?? "") && entry((last[last[1] === "run" ? 2 : 1] ?? "").replace(/^['"]|['"]$/g, ""))
}

/**
 * The machine's command: install `packages` with Bun into an empty directory, then run the platform's compute worker,
 * which exits once no task is left. Refuses a package spec that is not plainly a name and a version.
 */
export const machineCommand = (packages: ReadonlyArray<string>): ReadonlyArray<string> => {
  const bad = packages.find((one) => !PACKAGE_SPEC.test(one))
  if (bad !== undefined) throw new Error(`"${bad}" is no package name and version a machine may install`)
  if (!packages.some((one) => one.startsWith("@jive-sh/workflow-platform@"))) throw new Error("a machine installs @jive-sh/workflow-platform, whose compute worker it runs")
  const script = [
    "set -e",
    "mkdir -p /work && cd /work",
    `echo '{"private":true}' > package.json`,
    `bun add --no-progress ${packages.join(" ")} > /dev/null`,
    `exec bun ${COMPUTE_WORKER_ENTRY}`,
  ].join("; ")
  return ["sh", "-c", script]
}
