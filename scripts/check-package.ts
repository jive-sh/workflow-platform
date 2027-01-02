import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { Array as Arr, Effect, Option, Schema } from "effect";
import ts from "typescript";

/**
 * Packs what the last build made, as it is published, and looks into it: every file that a published file names by a relative path has
 * to be there, everything package.json points at too, and no test or test helper. The build comes first: `bun run jive:cicd:build`.
 */
const root = join(import.meta.dir, "..");
const base = join(root, "dist/base");

const run = (command: ReadonlyArray<string>, cwd: string) => {
  const { exitCode, stderr, stdout } = Bun.spawnSync([...command], { cwd });
  if (exitCode !== 0) throw new Error(`${command.join(" ")} failed: ${stderr.toString()}${stdout.toString()}`);
};

const Target = Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.String)]);
const Manifest = Schema.fromJsonString(Schema.Struct({ main: Schema.String, types: Schema.String, exports: Schema.Record(Schema.String, Target) }));

const firstGroups = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((match) => Option.getOrThrow(Arr.get(match, 1)));

/** The relative paths a file names: what it imports or reads beside itself, and in a tsconfig.json every one there is. */
const relativePathsIn = (file: string, text: string): ReadonlyArray<string> => {
  if (file.endsWith("tsconfig.json")) return firstGroups(text, /"(\.\.?\/[^"]*)"/g);
  if (!/\.[tj]s$/.test(file)) return [];
  const { importedFiles, referencedFiles } = ts.preProcessFile(text, true, true);
  const named = [...importedFiles, ...referencedFiles].map(({ fileName }) => fileName);
  return [...named, ...firstGroups(text, /new URL\(\s*"(\.[^"]*)"\s*,\s*import\.meta\.url/g)].filter((path) => path.startsWith("."));
};

/** What makes a file one of the tests: its name, or a folder only they use. */
const isOfTests = (file: string) => /\.(test|spec|fixture)\.|(^|\/)(tests?|testing|fixtures?|fakes?|wire)[./]|transcript\.json$/.test(file);

const problemsOf = async (published: string) => {
  const files = [...new Bun.Glob("**/*").scanSync({ cwd: published, dot: true })].sort();
  const read = (file: string) => readFileSync(join(published, file), "utf8");
  const isThere = (path: string) =>
    [path, `${path}.ts`, `${path}.js`, `${path}/index.ts`, `${path}/index.js`, path.replace(/\.js$/, ".ts")].some((candidate) => files.includes(candidate));

  const missing = files.flatMap((file) =>
    relativePathsIn(file, read(file))
      .filter((path) => !isThere(posix.join(posix.dirname(file), path)))
      .map((path) => `${file} names ${path}, which isn't published`),
  );
  const { main, types, exports } = Schema.decodeUnknownSync(Manifest)(read("package.json"));
  const pointedAt = [main, types, ...Object.values(exports).flatMap((target) => (typeof target === "string" ? [target] : Object.values(target)))];
  const nowhere = pointedAt
    .map((path) => posix.normalize(path))
    .filter((path) => (path.endsWith("/*") ? !files.some((file) => file.startsWith(path.slice(0, -1))) : !files.includes(path)))
    .map((path) => `package.json points at ${path}, which isn't published`);
  const tests = files.filter(isOfTests).map((file) => `${file} is published, though only the tests use it`);

  // A build from before the last change would be looked into in place of this one.
  const isAsInSource = async (file: string) => {
    const source = Bun.file(join(root, file));
    return (await source.exists()) && (await source.text()) === read(file);
  };
  const copied = files.filter((file) => /^(src|component|worker|dashboard)\//.test(file));
  const checked = await Promise.all(copied.map(async (file) => ({ file, isSame: await isAsInSource(file) })));
  const stale = checked.filter(({ isSame }) => !isSame).map(({ file }) => `${file} isn't what the source has: build again`);
  return { count: files.length, problems: [...missing, ...nowhere, ...tests, ...stale] };
};

if (!(await Bun.file(join(base, "package.json")).exists())) throw new Error("there is no dist/base to look into: run `bun run jive:cicd:build` first");
const folder = mkdtempSync(join(tmpdir(), "package-"));
try {
  run(["bun", "pm", "pack", "--ignore-scripts", "--filename", join(folder, "package.tgz")], base);
  run(["tar", "-xzf", "package.tgz"], folder);
  const { count, problems } = await problemsOf(join(folder, "package"));
  if (problems.length > 0) throw new Error(`the package can't be published as it is:\n${problems.map((problem) => `  ${problem}`).join("\n")}`);
  Effect.runSync(Effect.log(`The package holds ${count} files, and every relative path in them leads to one`));
} finally {
  rmSync(folder, { recursive: true, force: true });
}
