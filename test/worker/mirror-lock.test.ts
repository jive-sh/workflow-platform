import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Array as Arr, Cause, Effect, Exit, Option, Record } from "effect";
import { flockMirrorLocks } from "../../worker/mirror-lock";

/**
 * The lock every writer of a mirror holds, tested with the machine's real `flock` on a local disk. That two machines'
 * locks on one NFSv4.1 share exclude each other, and that the server releases a dead machine's lock, is read from
 * specifications (flock(2); RFC 8881 §8.4.1) and proved only by the live run on a droplet.
 */
const SCRATCH_PARENT = join(import.meta.dir, "..", "..", ".mirror-lock-test-runs");
const created: Array<string> = [];
const started: Array<Bun.Subprocess> = [];

const scratch = (prefix: string): string => {
  mkdirSync(SCRATCH_PARENT, { recursive: true });
  const dir = mkdtempSync(join(SCRATCH_PARENT, `${prefix}-`));
  created.push(dir);
  return dir;
};

afterEach(() => {
  for (const proc of started.splice(0)) proc.kill("SIGKILL");
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (existsSync(SCRATCH_PARENT) && readdirSync(SCRATCH_PARENT).length === 0) rmSync(SCRATCH_PARENT, { recursive: true, force: true });
});

const holdFor = (input: { readonly lockPath: string; readonly timeoutMs: number }) =>
  Effect.runPromiseExit(Effect.scoped(Effect.gen(() => flockMirrorLocks.hold(input))));

const fixture = (name: string, args: ReadonlyArray<string>) => {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, name), ...args], { stdout: "pipe", stderr: "pipe" });
  started.push(proc);
  return proc;
};

/** Reads `proc`'s stdout until it says `held`. */
const untilHeld = async (proc: ReturnType<typeof fixture>): Promise<void> => {
  const reader = proc.stdout.getReader();
  let seen = "";
  while (!seen.includes("held")) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error(`the holder ended before it held the lock: ${await new Response(proc.stderr).text()}`);
    seen += new TextDecoder().decode(chunk.value);
  }
  reader.releaseLock();
};

const git = (args: ReadonlyArray<string>, cwd: string): string => {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...Record.getSomes(Record.map(process.env, Option.fromUndefinedOr)),
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@jive.sh",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@jive.sh",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
};

describe("a mirror's lock", () => {
  test("is held by one holder at a time: a second waits, and fails once it has waited its limit", async () => {
    const lockPath = join(scratch("one"), "repo.git.lock");
    const holder = fixture("mirror-lock-holder.fixture.ts", [lockPath]);
    await untilHeld(holder);
    const waited = await holdFor({ lockPath, timeoutMs: 600 });
    expect(Exit.isFailure(waited)).toBe(true);
    expect(Exit.isFailure(waited) ? Cause.pretty(waited.cause) : "").toContain("another writer held it for more than 1 s");
  });

  test("is released when the process holding it is killed while it writes", async () => {
    const lockPath = join(scratch("killed"), "repo.git.lock");
    const holder = fixture("mirror-lock-holder.fixture.ts", [lockPath]);
    await untilHeld(holder);
    holder.kill("SIGKILL");
    await holder.exited;
    const after = await holdFor({ lockPath, timeoutMs: 5_000 });
    expect(Exit.isSuccess(after)).toBe(true);
  });

  test("keeps two processes' writes to one mirror from overlapping, and the mirror stays whole", async () => {
    const root = scratch("writers");
    const upstream = join(root, "upstream.git");
    const seed = join(root, "seed");
    git(["init", "--bare", upstream], root);
    git(["init", "-b", "main", seed], root);
    writeFileSync(join(seed, "README.md"), "v1\n", "utf8");
    git(["add", "README.md"], seed);
    git(["-c", "commit.gpgsign=false", "commit", "-m", "first"], seed);
    git(["push", upstream, "main"], seed);
    const mirrorsRoot = join(root, "volume");
    const log = join(root, "writes.log");
    writeFileSync(log, "", "utf8");

    const writers = Arr.range(1, 2).map((index) => fixture("mirror-writer.fixture.ts", [mirrorsRoot, upstream, log, join(root, `checkouts-${index}`)]));
    const exits = await Promise.all(writers.map(async (writer) => ({ code: await writer.exited, stderr: await new Response(writer.stderr).text() })));
    expect(exits).toEqual([
      { code: 0, stderr: expect.any(String) },
      { code: 0, stderr: expect.any(String) },
    ]);

    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines.length).toBe(20);
    // Strictly enter, leave, enter, leave…, each leave by the process that entered.
    for (let index = 0; index < lines.length; index += 2) {
      const [enter, leave] = [Option.getOrElse(Arr.get(lines, index), () => ""), Option.getOrElse(Arr.get(lines, index + 1), () => "")];
      expect(enter.startsWith("enter ")).toBe(true);
      expect(leave).toBe(enter.replace("enter ", "leave "));
    }
    expect(new Set(lines.map((line) => Option.getOrElse(Arr.get(line.split(" "), 1), () => ""))).size).toBe(2);
    const mirror = join(mirrorsRoot, "jive-sh", "jive.git");
    expect(git(["rev-parse", "--is-bare-repository"], mirror)).toBe("true");
    git(["fsck", "--connectivity-only"], mirror);
  });
});
