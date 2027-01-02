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
 * The shell step before a machine's install: it stops the machine, naming Bun, on an image without Bun, as `INSTALL_GIT`
 * does for git.
 */
const REQUIRE_BUN =
  'command -v bun > /dev/null || { echo "machineCommand: this image has no bun, which installs and runs the platform\'s worker: use an image with Bun" >&2; exit 1; }';

/**
 * The shell step that enters the directory the platform is installed in, which needs no root. It is `/work` where the
 * machine's user may write it, as on every image that runs as root, so such an image starts as it always has. Otherwise,
 * as on an image whose user isn't root, it is a new directory in the temporary directory that only that user may read or
 * write (`mktemp -d` makes it with mode 700), with Bun's install cache inside it when the user's home can't be written, as
 * for a user the image has no account for.
 */
const ENTER_INSTALL_DIRECTORY =
  'if mkdir -p /work 2> /dev/null && [ -w /work ]; then cd /work; else work=$(mktemp -d "${TMPDIR:-/tmp}/jive-work.XXXXXX"); cd "$work"; [ -w "${HOME:-/}" ] || export BUN_INSTALL_CACHE_DIR="$work/.bun-install-cache"; fi';

/** The installed platform's module that reads the session from a descriptor: a platform that has it is handed it there. */
const SESSION_DESCRIPTOR_MODULE = "node_modules/@jive-sh/workflow-platform/worker/session-descriptor.ts";

/**
 * The shell steps that keep the session out of every environment once package code can run. First the session moves
 * from `JIVE_ORG_SESSION_TOKEN` into a shell variable of its own, which no program the shell starts gets (it is unset
 * first, so an image can't have exported it). The install then runs no package's scripts, so no package code runs while
 * the shell holds the session.
 */
const TAKE_SESSION = ["unset jive_session", 'jive_session="$JIVE_ORG_SESSION_TOKEN"', "unset JIVE_ORG_SESSION_TOKEN"];

/**
 * How the shell starts the worker: with `exec`, so the worker takes the shell's place, the session on descriptor 3, fed by
 * a here-document, which dash, busybox's ash and bash feed through a pipe for a text this short, and no session in any
 * environment. A platform without `SESSION_DESCRIPTOR_MODULE`, which reads only `JIVE_ORG_SESSION_TOKEN`, gets the
 * variable back. The last statement stays `exec bun <the worker>`, which `runsBundledWorker` reads.
 */
const START_WORKER = [
  `if [ -f ${SESSION_DESCRIPTOR_MODULE} ]; then export JIVE_ORG_SESSION_FD=3; exec bun ${COMPUTE_WORKER_ENTRY} 3<<JIVE_SESSION\n$jive_session\nJIVE_SESSION\nfi`,
  'export JIVE_ORG_SESSION_TOKEN="$jive_session"',
  `exec bun ${COMPUTE_WORKER_ENTRY}`,
];

/**
 * The machine's command: install the platform at the version its organization's server runs, which the launcher puts in
 * `JIVE_PLATFORM_VERSION`, and `packages` beside it, with Bun into an empty directory (`ENTER_INSTALL_DIRECTORY`) and
 * without their install scripts, then run the platform's compute worker, which exits once no task is left, with the
 * session on a descriptor (`TAKE_SESSION`, `START_WORKER`). It runs as whatever user the image runs as, root or not, and
 * stops the machine before the install, naming Bun, on an image without Bun (`REQUIRE_BUN`). A workflow package names
 * only its own packages: a platform version among them is left out, so a package published before 6.3.0 installs its
 * organization's platform too. Refuses a package spec that is not plainly a name and a version.
 */
export const machineCommand = (packages: ReadonlyArray<string>): ReadonlyArray<string> => {
  const maybeBad = Arr.findFirst(packages, (one) => !PACKAGE_SPEC.test(one));
  if (Option.isSome(maybeBad)) throw new Error(`"${maybeBad.value}" is no package name and version a machine may install`);
  const installed = ['"@jive-sh/workflow-platform@$JIVE_PLATFORM_VERSION"', ...packages.filter((one) => !isPlatformSpec(one))];
  const script = [
    "set -e",
    REQUIRE_BUN,
    ENTER_INSTALL_DIRECTORY,
    `echo '{"private":true}' > package.json`,
    ...TAKE_SESSION,
    `bun add --ignore-scripts --no-progress ${installed.join(" ")} > /dev/null`,
    ...START_WORKER,
  ].join("; ");
  return ["sh", "-c", script];
};

/**
 * The shell step `withGit` puts before a machine's command. It does nothing on an image that has git. Otherwise it
 * installs git with apt-get on Debian and Ubuntu, or apk on Alpine, which needs root, as every `oven/bun` image runs.
 * When it can't, it stops the machine before the worker starts, saying why on stderr: no package manager it knows, or no
 * root. The launcher keeps the end of that output on the launch (`endedBeforeTask`).
 */
export const INSTALL_GIT = [
  "if ! command -v git > /dev/null; then",
  'if [ "$(id -u)" != 0 ]; then echo "withGit: this image has no git, and it runs as user $(id -u), so git can\'t be installed: use an image with git, or one that runs as root" >&2; exit 1;',
  "elif command -v apt-get > /dev/null; then export DEBIAN_FRONTEND=noninteractive; apt-get update -qq > /dev/null; apt-get install -qq -y --no-install-recommends git > /dev/null;",
  "elif command -v apk > /dev/null; then apk add --no-cache -q git > /dev/null;",
  'else echo "withGit: this image has no git, and neither apt-get nor apk to install it with: use an image with git" >&2; exit 1;',
  "fi;",
  "fi",
].join(" ");

/**
 * `command`, a machine's `sh -c <script>` such as `machineCommand` makes, with git installed first when the image lacks it,
 * as a step that keeps git mirrors (`gitMirrors`) needs: no `oven/bun` image has git. It costs one package download when
 * each machine starts, not per task. The script's last statement is unchanged, so the graph validator still finds the
 * platform's bundled worker. Refuses a command that is not `sh -c <script>`.
 */
export const withGit = (command: ReadonlyArray<string>): ReadonlyArray<string> => {
  const maybeScript = Option.filter(
    Arr.get(command, 2),
    () => command.length === 3 && Option.contains(Arr.get(command, 0), "sh") && Option.contains(Arr.get(command, 1), "-c"),
  );
  if (Option.isNone(maybeScript))
    throw new Error(`withGit adds git to a command of the form sh -c <script>, such as machineCommand makes; this one is ${JSON.stringify(command)}`);
  return ["sh", "-c", `set -e; ${INSTALL_GIT}; ${maybeScript.value}`];
};
