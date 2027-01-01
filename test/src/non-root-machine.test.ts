import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Array as Arr, Option, Schema } from "effect";
import { COMPUTE_WORKER_ENTRY, machineCommand } from "../../src/compute/command";

/**
 * A machine runs its image as the image's own user: a compute connector runs the container without `--user` and with
 * `--security-opt no-new-privileges`, so nothing in it can become root (jive-connector-digitalocean's `dockerRun`). These
 * tests run `machineCommand` and the worker's git mirrors in real containers, as root and as an image whose default user
 * isn't root, without changing the image. The images are pulled from Docker Hub or built on them, so the tests run where
 * Docker is: on every CI run, and on a machine that has it.
 */

const isCi = Option.contains(Option.fromUndefinedOr(process.env["CI"]), "true");
const maybeDocker = Option.fromNullOr(Bun.which("docker"));
const runsContainers = Option.isSome(maybeDocker) || isCi;

/** The platform the install step installs: any published version serves, since each test stops before the worker runs. */
const INSTALLED_PLATFORM = "7.0.2";
/** The user the test image runs as by default. The image has no account for it, so its home is `/`, which it may not write. */
const IMAGE_USER = "10001";
/** An image whose default user isn't root, built on Bun's Alpine image with git added, whose `flock` is busybox's. */
const NON_ROOT_IMAGE = "jive-workflow-platform-test/non-root:1";
const NON_ROOT_DOCKERFILE = ["FROM oven/bun:1-alpine", "RUN apk add --no-cache git", `USER ${IMAGE_USER}`, ""].join("\n");
/** This repository, mounted read-only into a container so a fixture can run the worker's own code there. */
const REPOSITORY = join(import.meta.dir, "..", "..");
const MIRROR_FIXTURE = "/platform/test/worker/non-root-mirror.fixture.ts";
/** Docker's flags that mount this repository where `MIRROR_FIXTURE` is read from. */
const PLATFORM_MOUNT = ["--volume", `${REPOSITORY}:/platform:ro`];
/** What the fixture says: the start check's problem, and with `checkout`, the two checkouts' README or the failure, and how long they took. */
const FixtureAnswer = Schema.Struct({
  problem: Schema.OptionFromOptionalKey(Schema.String),
  readmes: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
  failure: Schema.OptionFromOptionalKey(Schema.String),
  seconds: Schema.OptionFromOptionalKey(Schema.Number),
});
const decodeFixtureAnswer = Schema.decodeUnknownSync(Schema.fromJsonString(FixtureAnswer));
/** The fixture's failure, or nothing to match when it has none, so that a test expecting one fails on it. */
const failureOf = (answer: typeof FixtureAnswer.Type): string => Option.getOrElse(answer.failure, () => "");
/** How long the fixture's checkouts took, or forever when it didn't say, so that a test expecting a quick end fails on it. */
const secondsOf = (answer: typeof FixtureAnswer.Type): number => Option.getOrElse(answer.seconds, () => Number.POSITIVE_INFINITY);

interface Ran {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

const docker = async (args: ReadonlyArray<string>, stdin = ""): Promise<Ran> => {
  const binary = Option.getOrThrowWith(maybeDocker, () => new Error("CI runs these tests, and its runner has no docker"));
  const proc = Bun.spawn([binary, ...args], { stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
};

/** `machineCommand`'s script, with `probe` run where the platform's worker would start. */
const untilWorker = (probe: string): string => {
  const script = Option.getOrThrow(Arr.get(machineCommand([]), 2));
  const start = `exec bun ${COMPUTE_WORKER_ENTRY}`;
  if (!script.endsWith(start)) throw new Error(`machineCommand's script no longer ends by starting the worker: ${script}`);
  return `${script.slice(0, -start.length)}${probe}`;
};

/** Where the platform was installed, who owns that directory with what mode, whether the worker is there, and where Bun cached. */
const INSTALL_PROBE = [
  'echo "dir=$PWD"',
  'stat -c "owner=%u mode=%a" .',
  `test -f ${COMPUTE_WORKER_ENTRY} && echo installed`,
  'echo "cache=${BUN_INSTALL_CACHE_DIR:-home}"',
].join("; ");

/** Builds `NON_ROOT_IMAGE`, once, before the tests that run it. */
const buildNonRootImage = async (): Promise<void> => {
  if (!runsContainers) return;
  const built = await docker(["build", "--quiet", "--tag", NON_ROOT_IMAGE, "-"], NON_ROOT_DOCKERFILE);
  if (built.exitCode !== 0) throw new Error(`the test image could not be built: ${built.stderr}`);
};

beforeAll(buildNonRootImage, 300_000);

describe("machineCommand", () => {
  test.skipIf(!runsContainers)(
    "installs into /work, as before, on an image that runs as root",
    async () => {
      const run = await docker(["run", "--rm", "-e", `JIVE_PLATFORM_VERSION=${INSTALLED_PLATFORM}`, "oven/bun:1", "sh", "-c", untilWorker(INSTALL_PROBE)]);
      expect({ exitCode: run.exitCode, stderr: run.exitCode === 0 ? "" : run.stderr }).toEqual({ exitCode: 0, stderr: "" });
      expect(run.stdout.trim().split("\n")).toEqual(["dir=/work", "owner=0 mode=755", "installed", "cache=home"]);
    },
    300_000,
  );

  test.skipIf(!runsContainers)(
    "installs into a directory only the image's user may read, with Bun's cache in it, on an image whose user isn't root and has no home",
    async () => {
      const run = await docker(["run", "--rm", "-e", `JIVE_PLATFORM_VERSION=${INSTALLED_PLATFORM}`, NON_ROOT_IMAGE, "sh", "-c", untilWorker(INSTALL_PROBE)]);
      expect({ exitCode: run.exitCode, stderr: run.exitCode === 0 ? "" : run.stderr }).toEqual({ exitCode: 0, stderr: "" });
      const lines = run.stdout.trim().split("\n");
      const dir = Option.getOrElse(
        Option.map(Arr.head(lines), (line) => line.slice("dir=".length)),
        () => "",
      );
      expect(dir).toMatch(/^\/tmp\/jive-work\.[A-Za-z0-9]{6}$/);
      expect(lines).toEqual([`dir=${dir}`, `owner=${IMAGE_USER} mode=700`, "installed", `cache=${dir}/.bun-install-cache`]);
    },
    300_000,
  );

  test.skipIf(!runsContainers)(
    "leaves the session readable only by the user the machine runs as: no file holds it, and another user reads neither it nor the install",
    async () => {
      const token = "jive_org_only-the-machine-user-reads-this";
      const started = await docker([
        "run",
        "--detach",
        "--rm",
        "--security-opt",
        "no-new-privileges",
        "-e",
        `JIVE_PLATFORM_VERSION=${INSTALLED_PLATFORM}`,
        "-e",
        `JIVE_ORG_SESSION_TOKEN=${token}`,
        NON_ROOT_IMAGE,
        "sh",
        "-c",
        untilWorker('echo "$PWD" > /tmp/jive-installed-in; exec sleep 600'),
      ]);
      expect(started.exitCode).toBe(0);
      const container = started.stdout.trim();
      try {
        const asUser = (user: string, script: string) => docker(["exec", "--user", user, container, "sh", "-c", script]);
        let installedIn = await asUser(IMAGE_USER, "cat /tmp/jive-installed-in");
        for (let waited = 0; installedIn.exitCode !== 0 && waited < 240; waited++) {
          await Bun.sleep(1000);
          installedIn = await asUser(IMAGE_USER, "cat /tmp/jive-installed-in");
        }
        const dir = installedIn.stdout.trim();
        expect(dir).toMatch(/^\/tmp\/jive-work\./);

        // The machine's process holds the session; its own user reads it, and no file anywhere it wrote holds it.
        expect((await asUser(IMAGE_USER, `grep -qF 'JIVE_ORG_SESSION_TOKEN=${token}' /proc/1/environ && echo readable`)).stdout.trim()).toBe("readable");
        expect((await asUser(IMAGE_USER, `grep -rlsF '${token}' '${dir}' /tmp; true`)).stdout).toBe("");

        // Another user of the same machine reads neither the session nor the installed platform.
        const otherReadsSession = await asUser("4242", "cat /proc/1/environ");
        expect(otherReadsSession.exitCode).not.toBe(0);
        expect(otherReadsSession.stderr).toContain("Permission denied");
        const otherReadsInstall = await asUser("4242", `ls '${dir}'`);
        expect(otherReadsInstall.exitCode).not.toBe(0);
        expect(otherReadsInstall.stderr).toContain("Permission denied");
      } finally {
        await docker(["rm", "--force", container]);
      }
    },
    300_000,
  );
});

describe("a machine whose image lacks a tool it needs ends before the worker starts, naming it", () => {
  test.skipIf(!runsContainers).each([
    { name: "as root", user: "0" },
    { name: "as another user", user: IMAGE_USER },
  ])(
    "Bun, $name",
    async ({ user }) => {
      const run = await docker(["run", "--rm", "--user", user, "alpine:3.24", ...machineCommand([])]);
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain("machineCommand: this image has no bun, which installs and runs the platform's worker: use an image with Bun");
    },
    300_000,
  );

  test.skipIf(!runsContainers)(
    "a shell, which the container runtime names, and the connector keeps that output on the launch",
    async () => {
      const run = await docker(["run", "--rm", "gcr.io/distroless/base-nossl-debian13", ...machineCommand([])]);
      expect(run.exitCode).toBe(127);
      expect(run.stderr).toContain('"sh": executable file not found');
    },
    300_000,
  );

  test.skipIf(!runsContainers)(
    "git, for a step that keeps git mirrors, before the worker takes a task",
    async () => {
      const run = await docker(["run", "--rm", "--user", IMAGE_USER, ...PLATFORM_MOUNT, "oven/bun:1-alpine", "bun", MIRROR_FIXTURE, "/tmp", "check"]);
      expect({ exitCode: run.exitCode, stderr: run.exitCode === 0 ? "" : run.stderr }).toEqual({ exitCode: 0, stderr: "" });
      expect(decodeFixtureAnswer(run.stdout.trim()).problem).toEqual(Option.some("git is not on this machine's image"));
    },
    300_000,
  );
});

describe("git mirrors on a mount, on an image whose user isn't root", () => {
  const volumes: Array<string> = [];
  afterAll(async () => {
    if (!runsContainers) return;
    for (const volume of volumes.splice(0)) await docker(["volume", "rm", "--force", volume]);
  });

  /** A new volume, set up by root with `setup` (where the volume is `/m`), as a share another machine or person prepared. */
  const volumeSetUpWith = async (setup: string): Promise<string> => {
    const volume = `jive-platform-test-mirrors-${crypto.randomUUID().slice(0, 8)}`;
    volumes.push(volume);
    expect((await docker(["volume", "create", volume])).exitCode).toBe(0);
    const prepared = await docker(["run", "--rm", "--user", "0", "--entrypoint", "sh", "--volume", `${volume}:/m`, NON_ROOT_IMAGE, "-c", setup]);
    expect({ exitCode: prepared.exitCode, stderr: prepared.stderr }).toEqual({ exitCode: 0, stderr: "" });
    return volume;
  };

  /** Two tasks' checkouts through the image's own user, with the volume mounted as the connector mounts a share. */
  const checkoutsOn = async (volume: string) => {
    const mirrors = ["--volume", `${volume}:/mnt/mirrors`];
    const run = await docker(["run", "--rm", ...PLATFORM_MOUNT, ...mirrors, NON_ROOT_IMAGE, "bun", MIRROR_FIXTURE, "/mnt/mirrors", "checkout"]);
    expect({ exitCode: run.exitCode, stderr: run.exitCode === 0 ? "" : run.stderr }).toEqual({ exitCode: 0, stderr: "" });
    return decodeFixtureAnswer(run.stdout.trim());
  };

  test.skipIf(!runsContainers)(
    "keep working where the user may write the mount: the second task fetches into the mirror the first one made",
    async () => {
      const answer = await checkoutsOn(await volumeSetUpWith(`chown ${IMAGE_USER} /m`));
      expect({ problem: answer.problem, readmes: answer.readmes }).toEqual({ problem: Option.none(), readmes: Option.some(["v1\n", "v2\n"]) });
    },
    300_000,
  );

  test.skipIf(!runsContainers)(
    "fail at start, naming the mount and the user, where the user may not write it",
    async () => {
      const answer = await checkoutsOn(await volumeSetUpWith("chown 0:0 /m && chmod 755 /m"));
      const refused = [
        `user ${IMAGE_USER} may not write /mnt/mirrors, where the mirrors are kept (EACCES)`,
        "give that user write access to the share, or mount it read-only",
      ].join(": ");
      expect(answer.problem).toEqual(Option.some(refused));
      expect(failureOf(answer)).toContain("/mnt/mirrors/jive-sh");
      expect(secondsOf(answer)).toBeLessThan(30);
    },
    300_000,
  );

  test.skipIf(!runsContainers)(
    "fail at once, naming the lock file, where another user's machine made the repository's folder, instead of waiting out the lock",
    async () => {
      const answer = await checkoutsOn(await volumeSetUpWith(`chown ${IMAGE_USER} /m && mkdir /m/jive-sh && chmod 755 /m/jive-sh`));
      expect(answer.problem).toEqual(Option.none());
      expect(failureOf(answer)).toContain("can't open '/mnt/mirrors/jive-sh/example.git.lock'");
      expect(failureOf(answer)).not.toContain("another writer held it");
      expect(secondsOf(answer)).toBeLessThan(30);
    },
    300_000,
  );
});
