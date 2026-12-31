import { expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import { INSTALL_GIT, machineCommand, runsBundledWorker, withGit } from "../../src/compute/command";

/**
 * `withGit` puts git on a machine whose image lacks it, before the platform's worker starts. The images are pulled from
 * Docker Hub, so the tests that run them run where Docker is: on every CI run, and on a machine that has it.
 */

const scriptOf = (command: ReadonlyArray<string>): string => Option.getOrThrow(Arr.get(command, 2));

test("puts the install before the whole script, so the validator still finds the bundled worker in its last statement", () => {
  const plain = machineCommand(["reports@1.0.0"]);
  const command = withGit(plain);
  expect(command).toEqual(["sh", "-c", `set -e; ${INSTALL_GIT}; ${scriptOf(plain)}`]);
  expect(runsBundledWorker(command)).toBe(true);
});

test.each([
  { name: "a command that runs no shell", command: ["bun", "run", "worker.ts"] },
  { name: "a shell given no script", command: ["sh", "-c"] },
  { name: "a shell given more than a script", command: ["sh", "-c", "true", "extra"] },
  { name: "another shell flag", command: ["sh", "-e", "true"] },
])("refuses $name", ({ command }) => {
  expect(() => withGit(command)).toThrow("withGit adds git to a command of the form sh -c <script>");
});

const isCi = Option.contains(Option.fromUndefinedOr(process.env["CI"]), "true");
const maybeDocker = Option.fromNullOr(Bun.which("docker"));

/** Runs `script` after `INSTALL_GIT` in `image`, as `user` when given, and answers what it printed and how it exited. */
const runIn = async (input: {
  readonly image: string;
  readonly maybeUser: Option.Option<string>;
  readonly entrypoint: Option.Option<string>;
  readonly script: string;
}) => {
  const docker = Option.getOrThrowWith(maybeDocker, () => new Error("CI runs these tests, and its runner has no docker"));
  const flags = [
    ...Option.match(input.maybeUser, { onNone: () => [], onSome: (user) => ["--user", user] }),
    ...Option.match(input.entrypoint, { onNone: () => [], onSome: (entrypoint) => ["--entrypoint", entrypoint] }),
  ];
  const shell = Option.isSome(input.entrypoint) ? [] : ["sh"];
  const proc = Bun.spawn([docker, "run", "--rm", ...flags, input.image, ...shell, "-c", `set -e; ${INSTALL_GIT}; ${input.script}`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
};

test.skipIf(Option.isNone(maybeDocker) && !isCi).each([
  { name: "Bun's Debian image (oven/bun:1), as root", image: "oven/bun:1" },
  { name: "Bun's Alpine image (oven/bun:1-alpine), as root", image: "oven/bun:1-alpine" },
])(
  "installs git on $name, which then also has flock",
  async ({ image }) => {
    const run = await runIn({ image, maybeUser: Option.none(), entrypoint: Option.none(), script: "git --version; command -v flock" });
    expect({ exitCode: run.exitCode, stderr: run.exitCode === 0 ? "" : run.stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(run.stdout).toMatch(/^git version \d+\.\d+/m);
    expect(run.stdout).toMatch(/flock$/m);
  },
  300_000,
);

test.skipIf(Option.isNone(maybeDocker) && !isCi)(
  "stops a machine whose image has no git and doesn't run as root, saying so, before anything after it runs",
  async () => {
    const run = await runIn({ image: "oven/bun:1", maybeUser: Option.some("1000"), entrypoint: Option.none(), script: "echo reached" });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("withGit: this image has no git, and it runs as user 1000, so git can't be installed");
    expect(run.stdout).not.toContain("reached");
  },
  300_000,
);

test.skipIf(Option.isNone(maybeDocker) && !isCi)(
  "does nothing on an image that has git, even one that doesn't run as root",
  async () => {
    const run = await runIn({ image: "alpine/git:2.47.2", maybeUser: Option.some("1000"), entrypoint: Option.some("sh"), script: "git --version" });
    expect({ exitCode: run.exitCode, stderr: run.exitCode === 0 ? "" : run.stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(run.stdout).toMatch(/^git version 2\.47\.2/m);
  },
  300_000,
);
