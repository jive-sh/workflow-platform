import { Array as Arr, Option } from "effect";

/** A worker's name in its pool: the workflow's name in the connector's spelling, then a unique part; at most 40 characters. */
export const workerNameOf = (input: { readonly workflow: string; readonly unique: string }): string => {
  const slug = input.workflow
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const unique = input.unique
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 16);
  const head = slug.slice(0, 40 - unique.length - 1).replace(/-+$/g, "");
  return head.length === 0 ? unique : `${head}-${unique}`;
};

/** A package a machine may install: `name@version` or `@scope/name@version`, nothing a shell could read as more. */
const PACKAGE_SPEC = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@[0-9A-Za-z][0-9A-Za-z.+-]*$/;

/** The platform's compute worker, inside the machine's install directory. */
export const COMPUTE_WORKER_ENTRY = "node_modules/@jive-sh/workflow-platform/worker/compute-worker.ts";

/** Recognize direct execution and the install script emitted below. Custom worker entry points may supply their own services. */
export function runsBundledWorker(command: ReadonlyArray<string>): boolean {
  const entry = (arg: string) =>
    arg === COMPUTE_WORKER_ENTRY || arg.endsWith("/" + COMPUTE_WORKER_ENTRY) || arg === "@jive-sh/workflow-platform/worker/compute-worker.ts";
  const isBun = (word: string) => /(^|\/)bun$/.test(word);
  /** Whether a command's word at a position passes a test. A command without that word doesn't. */
  const passes = (words: ReadonlyArray<string>, index: number, test: (word: string) => boolean) => Option.exists(Arr.get(words, index), test);
  if (passes(command, 0, entry)) return true;
  const args = command.slice(1);
  if (passes(command, 0, isBun))
    return Option.exists(
      Arr.findFirst(args, (arg) => arg !== "run" && !arg.startsWith("-")),
      entry,
    );
  if (!passes(command, 0, (word) => /(^|\/)(ba)?sh$/.test(word)) || !passes(args, 0, (word) => /^-[a-z]*c$/.test(word))) return false;
  const maybeLast = Option.flatMap(Arr.get(args, 1), (script) =>
    Arr.last(
      script
        .trim()
        .replace(/;$/, "")
        .split(/[;\n]|&&/),
    ),
  );
  const words = Option.match(maybeLast, { onNone: () => [], onSome: (last) => last.trim().split(/\s+/) });
  const last = passes(words, 0, (word) => word === "exec") ? words.slice(1) : words;
  const script = passes(last, 1, (word) => word === "run") ? 2 : 1;
  return passes(last, 0, isBun) && passes(last, script, (word) => entry(word.replace(/^['"]|['"]$/g, "")));
}

/** A platform version a workflow package names, which a machine never installs: it runs its organization's. */
const isPlatformSpec = (spec: string): boolean => spec.startsWith("@jive-sh/workflow-platform@");

/**
 * The machine's command: install the platform at the version its organization's server runs, which the launcher puts in
 * `JIVE_PLATFORM_VERSION`, and `packages` beside it, with Bun into an empty directory, then run the platform's compute
 * worker, which exits once no task is left. A workflow package names only its own packages: a platform version among them
 * is left out, so a package published before 6.3.0 installs its organization's platform too. Refuses a package spec that
 * is not plainly a name and a version.
 */
export const machineCommand = (packages: ReadonlyArray<string>): ReadonlyArray<string> => {
  const maybeBad = Arr.findFirst(packages, (one) => !PACKAGE_SPEC.test(one));
  if (Option.isSome(maybeBad)) throw new Error(`"${maybeBad.value}" is no package name and version a machine may install`);
  const installed = ['"@jive-sh/workflow-platform@$JIVE_PLATFORM_VERSION"', ...packages.filter((one) => !isPlatformSpec(one))];
  const script = [
    "set -e",
    "mkdir -p /work && cd /work",
    `echo '{"private":true}' > package.json`,
    `bun add --no-progress ${installed.join(" ")} > /dev/null`,
    `exec bun ${COMPUTE_WORKER_ENTRY}`,
  ].join("; ");
  return ["sh", "-c", script];
};
