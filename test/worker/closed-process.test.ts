import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Array as Arr, Option, Record, Schema } from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { COMPUTE_WORKER_ENTRY, machineCommand } from "../../src/compute/command";
import { PLATFORM_VERSION } from "../../src/platform-version";
import { closeToOtherProcesses } from "../../worker/closed-process";
import { sessionReadsOf } from "./session-reads";

/**
 * A machine's session reaches its compute worker in no environment, and no other process reads it from the worker. The
 * machine's command (`machineCommand`) installs with no package's scripts and hands the session to the worker on a
 * descriptor; the worker closes itself to the other processes of its user (`worker/closed-process.ts`) before it reads
 * it. These tests run that command, with this repository's platform installed in place of the published one, and a step
 * whose programs try to take a made-up session from the worker. They run on Linux only, the one system that has the
 * call; the container tests need Docker, which every CI run has.
 */

const isLinux = process.platform === "linux";
const isCi = Option.contains(Option.fromUndefinedOr(process.env["CI"]), "true");
const maybeDocker = Option.fromNullOr(Bun.which("docker"));
const runsContainers = isLinux && (Option.isSome(maybeDocker) || isCi);

/** A made-up session: nothing accepts it. */
const SESSION = "jive_org_made-up-for-the-closed-process-test";
const WANTED = `JIVE_ORG_SESSION_TOKEN=${SESSION}`;
/** This repository, which the tests install as the platform, and which a container mounts read-only at `/platform`. */
const REPOSITORY = join(import.meta.dir, "..", "..");
const WORKER = fileURLToPath(new URL("../../worker/compute-worker.ts", import.meta.url));
/** The step's module and its probe, from the installed platform's worker and from the step's module. */
const STEP_FROM_WORKER = "../test/worker/closed-process-step.fixture.ts";
const PROBE_FROM_STEP = "./closed-process-probe.fixture.ts";
/** The package whose install script would write what it found of the session, if Bun ran it. */
const SCRIPT_PROBE = "jive-script-probe@1.0.0";
/** What the probe says (`closed-process-probe.fixture.ts`). */
const Probed = Schema.Struct({ environment: Schema.String, memory: Schema.String, inherited: Schema.Boolean });
const ProbeRun = Schema.Struct({ stdout: Schema.fromJsonString(Probed), stderr: Schema.String, exitCode: Schema.Number });
const Report = Schema.Struct({ worker: Schema.Number, workDir: Schema.String, byDefault: ProbeRun, handedOn: ProbeRun });
const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(Report));
const CallBody = Schema.Struct({ path: Schema.String, args: Schema.Array(Schema.Unknown) });
const decodeCallBody = Schema.decodeUnknownSync(CallBody);
const Completed = Schema.Struct({
  measurements: Schema.Struct({ used: Schema.Struct({ ownCpuSeconds: Schema.Number, childCpuSeconds: Schema.Number, peakMemoryMb: Schema.Number }) }),
});
const decodeCompleted = Schema.decodeUnknownSync(Completed);

const folders: Array<string> = [];
afterAll(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A new folder anyone may write, as a container's user writes the reports into it. */
const newFolder = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "jive-closed-process-"));
  chmodSync(folder, 0o777);
  folders.push(folder);
  return folder;
};

/** `text` with `from` replaced by `to` once, or a failure that names it when the text no longer has it. */
const replacedOnce = (text: string, from: string, to: string): string => {
  if (!text.includes(from)) throw new Error(`machineCommand's script no longer has ${from}: ${text}`);
  return text.replace(from, to);
};

/**
 * `machineCommand`'s script for a workflow package that depends on `jive-script-probe`, with this repository at
 * `platform` installed as the platform and that package from its fixture folder. The script's package.json trusts that
 * package, so that Bun would run its install script if the install ran any.
 */
const machineScript = (platform: string): string =>
  [
    { from: '"@jive-sh/workflow-platform@$JIVE_PLATFORM_VERSION"', to: `"@jive-sh/workflow-platform@file:${platform}"` },
    { from: SCRIPT_PROBE, to: `jive-script-probe@file:${platform}/test/worker/fixtures/script-probe` },
    { from: `echo '{"private":true}'`, to: `echo '{"private":true,"trustedDependencies":["jive-script-probe"]}'` },
  ].reduce((script, { from, to }) => replacedOnce(script, from, to), Option.getOrThrow(Arr.get(machineCommand([SCRIPT_PROBE]), 2)));

/** The Convex value of no answer: no budgets, no task, and no withdrawal. */
const NOTHING = "null";

/**
 * An organization's deployment that hands out one task of `probing`, with `fields`, and keeps every call the worker
 * makes, by function. Every other call is answered with nothing: no budgets, and no task after the first.
 */
const deploymentHanding = (fields: Record.ReadonlyRecord<string, unknown>) => {
  const calls: Array<{ readonly path: string; readonly maybeArgs: Option.Option<unknown> }> = [];
  let handedOut = false;
  const answer = (value: string) => new Response(`{"status":"success","value":${value},"logLines":[]}`, { headers: { "content-type": "application/json" } });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const body = decodeCallBody(await request.json());
      calls.push({ path: body.path, maybeArgs: Arr.head(body.args) });
      if (body.path !== "workers:take" || handedOut) return answer(NOTHING);
      handedOut = true;
      return answer(JSON.stringify({ run: "run-1", workflow: "probing", step: "onMachine", task: { id: "task-1", fields, files: [], notes: [] } }));
    },
  });
  return { url: server.url.origin, calls, stop: () => server.stop(true) };
};

/** What the launcher puts in a machine's environment, for a deployment at `url` and the workflow module at `module`. */
const launcherSets = (url: string, module: string): Record.ReadonlyRecord<string, string> => ({
  JIVE_ORGANIZATION_URL: url,
  JIVE_ORGANIZATION_SITE_URL: url,
  JIVE_WORKER_MODULE: "workers",
  JIVE_ORG_SESSION_TOKEN: SESSION,
  JIVE_WORKER_ID: "compute:pool/one",
  JIVE_WORKFLOW: "probing",
  JIVE_WORKFLOW_MODULE: module,
  JIVE_COMPUTE_RESOURCE: "machines",
  JIVE_PLATFORM_VERSION: PLATFORM_VERSION,
});

/** This process's environment, without a JIVE_ variable a runner may set. */
const outsideJive = Record.filter(currentEnvironment(), (_value, name) => !name.startsWith("JIVE_"));

interface UntilReported<A> {
  readonly command: ReadonlyArray<string>;
  readonly env: Record.ReadonlyRecord<string, string>;
  readonly report: string;
  readonly whileRunning: (report: typeof Report.Type) => A;
}

/** Runs `command`, and, once `report` is written, `whileRunning` with the report; then waits for its end. */
const runUntilReported = async <A>(input: UntilReported<A>) => {
  const child = Bun.spawn([...input.command], { env: { ...input.env }, stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const isRunning = () => Option.isNone(Option.fromNullOr(child.exitCode));
  for (let waited = 0; !existsSync(input.report) && waited < 1500 && isRunning(); waited++) await Bun.sleep(200);
  const maybeSeen = existsSync(input.report) ? Option.some(input.whileRunning(decodeReport(readFileSync(input.report, "utf8")))) : Option.none<A>();
  const exitCode = await child.exited;
  const [stdout, stderr] = await output;
  return { exitCode, stdout, stderr, maybeSeen };
};

/** What the worker gives this process, its ancestor, which Linux's Yama setting lets read it as no other process may. */
const ancestorReadsOf = (pid: number) => sessionReadsOf({ pid, wanted: WANTED });

const dockerBinary = () => Option.getOrThrowWith(maybeDocker, () => new Error("CI runs these tests, and its runner has no docker"));

const docker = async (args: ReadonlyArray<string>) => {
  const child = Bun.spawn([dockerBinary(), ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exitCode };
};

// The images the container tests run, pulled once before them.
beforeAll(async () => {
  if (!runsContainers) return;
  for (const image of ["oven/bun:1", "oven/bun:1-alpine"]) {
    const pulled = await docker(["pull", "--quiet", image]);
    if (pulled.exitCode !== 0) throw new Error(`${image} could not be pulled: ${pulled.stderr}`);
  }
}, 300_000);

const REFUSED = { environment: "refused: EACCES", memory: "refused: EACCES", inherited: false };

describe("closeToOtherProcesses", () => {
  test("does nothing on a system other than Linux", () => {
    expect(closeToOtherProcesses({ platform: "darwin", libraries: [] })).toEqual(Option.none());
  });

  test("says why on Linux when it can't make the call", () => {
    expect(closeToOtherProcesses({ platform: "linux", libraries: ["libjive-no-such-library.so.6"] })).toEqual(
      Option.some(
        "none of the C libraries libjive-no-such-library.so.6 loads to call prctl(PR_SET_DUMPABLE, 0) with, so other processes of its user could read its environment and memory, its session among them",
      ),
    );
  });
});

describe("a machine's command on Linux", () => {
  test.skipIf(!isLinux)(
    "hands the worker its session in no environment, runs no install script, and the worker still heartbeats, measures the step and exits with code 0",
    async () => {
      const folder = newFolder();
      const report = join(folder, "report.json");
      const scriptReport = join(folder, "script-probe");
      const deployment = deploymentHanding({ probe: PROBE_FROM_STEP, report, wanted: WANTED, holdMs: 45_000 });
      try {
        const run = await runUntilReported({
          command: ["sh", "-c", machineScript(REPOSITORY)],
          env: { ...outsideJive, ...launcherSets(deployment.url, STEP_FROM_WORKER), SCRIPT_PROBE_REPORT: scriptReport },
          report,
          whileRunning: (seen) => ({ seen, ancestorReads: ancestorReadsOf(seen.worker) }),
        });
        expect({ exitCode: run.exitCode, stderr: run.exitCode === 0 ? "" : `${run.stdout}${run.stderr}` }).toEqual({ exitCode: 0, stderr: "" });
        const { seen, ancestorReads } = Option.getOrThrowWith(run.maybeSeen, () => new Error(`the step wrote no report: ${run.stdout}`));
        folders.push(seen.workDir);

        const paths = deployment.calls.map((call) => call.path);
        expect(paths.filter((path) => path === "workers:heartbeat").length).toBeGreaterThanOrEqual(1);
        expect(paths.filter((path) => path === "workers:fail")).toEqual([]);
        const completions = deployment.calls.filter((call) => call.path === "workers:complete");
        const completed = completions.map((call) => decodeCompleted(Option.getOrThrow(call.maybeArgs)).measurements.used);
        expect(completed.length).toBe(1);
        for (const used of completed) {
          expect(used.ownCpuSeconds).toBeGreaterThan(0);
          // The two probes ended and were waited for while the step ran.
          expect(used.childCpuSeconds).toBeGreaterThan(0);
          expect(used.peakMemoryMb).toBeGreaterThan(0);
        }

        // Neither way a step starts a program lets that program read the worker's environment or memory, or inherit the session.
        // Nor may this process, the worker's ancestor, which Yama's default lets read the memory of its descendants.
        expect({ byDefault: seen.byDefault.stdout, handedOn: seen.handedOn.stdout, ancestorReads }).toEqual({
          byDefault: REFUSED,
          handedOn: REFUSED,
          ancestorReads: { environment: "refused: EACCES", memory: "refused: EACCES" },
        });
        // The install ran no package's script.
        expect(existsSync(scriptReport)).toBe(false);
      } finally {
        await deployment.stop();
      }
    },
    300_000,
  );

  test.skipIf(!isLinux)(
    "lets a worker started with the session in the launcher's variable, as by an earlier command, take it from there",
    async () => {
      const report = join(newFolder(), "report.json");
      const deployment = deploymentHanding({ probe: PROBE_FROM_STEP, report, wanted: WANTED, holdMs: 0 });
      try {
        const run = await runUntilReported({
          command: ["bun", WORKER],
          env: { ...outsideJive, ...launcherSets(deployment.url, fileURLToPath(new URL("./closed-process-step.fixture.ts", import.meta.url))) },
          report,
          whileRunning: (seen) => seen,
        });
        expect({ exitCode: run.exitCode, stderr: run.exitCode === 0 ? "" : `${run.stdout}${run.stderr}` }).toEqual({ exitCode: 0, stderr: "" });
        const seen = Option.getOrThrowWith(run.maybeSeen, () => new Error(`the step wrote no report: ${run.stdout}`));
        expect(seen.handedOn.stdout).toEqual(REFUSED);
        const { environment, memory } = seen.byDefault.stdout;
        expect({ environment, memory }).toEqual({ environment: "refused: EACCES", memory: "refused: EACCES" });
      } finally {
        await deployment.stop();
      }
    },
    120_000,
  );

  test.skipIf(!isLinux)(
    "lets the worker still end itself with exit code 1 when its warm session passes its deadline",
    async () => {
      const child = Bun.spawn(["bun", fileURLToPath(new URL("./session-watchdog.fixture.ts", import.meta.url)), "closedBlocked"], {
        env: currentEnvironment(),
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = await child.exited;
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect({ exitCode, rest: stdout.trim().split("\n").slice(1) }).toEqual({ exitCode: 1, rest: [] });
      expect(stderr).toContain("passed its deadline without a renewal");
    },
    20_000,
  );
});

interface InContainer {
  readonly image: string;
  readonly flags: ReadonlyArray<string>;
  readonly shell: string;
  readonly script: (script: string) => string;
}

describe("a machine's command in a container", () => {
  /**
   * The machine's command in `image` as `flags` say (its root, unless they name a user), with this repository mounted
   * at /platform, the deployment on the host's loopback, and a folder for the reports at /report. `script` may change
   * the command's script first.
   */
  const runInContainer = async (input: InContainer) => {
    const folder = newFolder();
    const deployment = deploymentHanding({ probe: PROBE_FROM_STEP, report: "/report/report.json", wanted: WANTED, holdMs: 0 });
    try {
      const sets = { ...launcherSets(deployment.url, STEP_FROM_WORKER), SCRIPT_PROBE_REPORT: "/report/script-probe" };
      const env = Object.entries(sets).flatMap(([name, value]) => ["-e", `${name}=${value}`]);
      const run = await runUntilReported({
        command: [
          dockerBinary(),
          "run",
          "--rm",
          "--network",
          "host",
          "--security-opt",
          "no-new-privileges",
          "--cap-drop",
          "NET_RAW",
          ...input.flags,
          "--volume",
          `${REPOSITORY}:/platform:ro`,
          "--volume",
          `${folder}:/report`,
          ...env,
          input.image,
          input.shell,
          "-c",
          input.script(machineScript("/platform")),
        ],
        env: outsideJive,
        report: join(folder, "report.json"),
        whileRunning: (seen) => seen,
      });
      return { ...run, calls: deployment.calls, scriptRan: existsSync(join(folder, "script-probe")) };
    } finally {
      await deployment.stop();
    }
  };
  const asIs = (script: string) => script;

  test.skipIf(!runsContainers)(
    "hands the worker its session in no environment and runs no install script, as root without CAP_SYS_PTRACE, as a compute connector runs it",
    async () => {
      const run = await runInContainer({ image: "oven/bun:1", flags: [], shell: "sh", script: asIs });
      expect({ exitCode: run.exitCode, output: run.exitCode === 0 ? "" : `${run.stdout}${run.stderr}` }).toEqual({ exitCode: 0, output: "" });
      const seen = Option.getOrThrowWith(run.maybeSeen, () => new Error(`the step wrote no report: ${run.stdout}${run.stderr}`));
      expect({ byDefault: seen.byDefault.stdout, handedOn: seen.handedOn.stdout, scriptRan: run.scriptRan }).toEqual({
        byDefault: REFUSED,
        handedOn: REFUSED,
        scriptRan: false,
      });
    },
    300_000,
  );

  test.skipIf(!runsContainers)(
    "leaves no session in process 1's environment, which a program with CAP_SYS_PTRACE, never granted by a compute connector, reads with the worker's memory",
    async () => {
      const run = await runInContainer({ image: "oven/bun:1", flags: ["--cap-add", "SYS_PTRACE"], shell: "sh", script: asIs });
      expect(run.exitCode).toBe(0);
      const seen = Option.getOrThrowWith(run.maybeSeen, () => new Error(`the step wrote no report: ${run.stdout}${run.stderr}`));
      const { environment, inherited } = seen.byDefault.stdout;
      expect({ environment, inherited }).toEqual({ environment: "read, without the session", inherited: false });
      expect(seen.byDefault.stdout.memory).not.toStartWith("refused");
    },
    300_000,
  );

  test.skipIf(!runsContainers)(
    "takes no task, saying why, where the call fails",
    async () => {
      const profile = join(newFolder(), "no-dumpable.json");
      // Everything is allowed but prctl(PR_SET_DUMPABLE, …), which fails with EPERM.
      writeFileSync(
        profile,
        JSON.stringify({
          defaultAction: "SCMP_ACT_ALLOW",
          syscalls: [{ names: ["prctl"], action: "SCMP_ACT_ERRNO", errnoRet: 1, args: [{ index: 0, value: 4, op: "SCMP_CMP_EQ" }] }],
        }),
      );
      const run = await runInContainer({ image: "oven/bun:1", flags: ["--security-opt", `seccomp=${profile}`], shell: "sh", script: asIs });
      expect(run.exitCode).toBe(1);
      expect(run.stdout).toContain(
        "this compute worker can't start: prctl(PR_SET_DUMPABLE, 0) failed, returning -1, so other processes of its user could read its environment and memory, its session among them",
      );
      expect(run.calls.map((call) => call.path).filter((path) => path === "workers:take")).toEqual([]);
      expect(Option.isNone(run.maybeSeen)).toBe(true);
    },
    300_000,
  );

  test.skipIf(!runsContainers).each([
    { name: "dash, as root", image: "oven/bun:1", flags: [], shell: "sh" },
    { name: "busybox's ash, as a user that isn't root", image: "oven/bun:1-alpine", flags: ["--user", "10001"], shell: "sh" },
    { name: "bash, as root", image: "oven/bun:1", flags: [], shell: "bash" },
  ])(
    "feeds the session's descriptor through a pipe, with no file, and runs no install script: $name",
    async ({ image, flags, shell }) => {
      // The worker's place taken by a program that says what its descriptor 3 is.
      const showDescriptor = (script: string) => replacedOnce(script, `exec bun ${COMPUTE_WORKER_ENTRY} 3<<`, "exec readlink /proc/self/fd/3 3<<");
      const run = await runInContainer({ image, flags, shell, script: showDescriptor });
      expect({ exitCode: run.exitCode, stderr: run.exitCode === 0 ? "" : run.stderr }).toEqual({ exitCode: 0, stderr: "" });
      expect(run.stdout.trim()).toMatch(/^pipe:\[[0-9]+\]$/);
      expect(run.scriptRan).toBe(false);
    },
    300_000,
  );
});
