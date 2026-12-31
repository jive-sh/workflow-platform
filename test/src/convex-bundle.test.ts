import { expect, test } from "bun:test";
import { builtinModules } from "node:module";
import { join } from "node:path";

/**
 * Convex bundles an organization's functions for its own runtime, which has no Node builtins, and fails the deploy on the
 * first one it reaches ("Could not resolve node:fs"). These are the platform's modules such a bundle reaches: the package
 * root, the component, and two worker modules, because jive-agentic-workflow-skill-refinement's package root imports
 * worker/worker.ts and worker/platform-client.ts and its workflows import that root. 6.8.0 to 6.10.0 broke every such
 * deploy: worker.ts imported git-mirror-run.ts, which took GitWorkspaceError from git-workspace.ts and with it node:fs.
 */

const root = join(import.meta.dir, "..", "..");
const builtin = new RegExp(`^(node:.*|${builtinModules.map((name) => name.replace(/[/\\^$*+?.()|[\]{}]/g, "\\$&")).join("|")})$`);

/** Bundles `entrypoints` for the browser and answers each Node builtin they reach, as "importer -> builtin". */
const builtinsReachedFrom = async (entrypoints: ReadonlyArray<string>): Promise<ReadonlyArray<string>> => {
  const reached: Array<string> = [];
  const result = await Bun.build({
    entrypoints: entrypoints.map((entry) => join(root, entry)),
    target: "browser",
    throw: false,
    plugins: [
      {
        name: "record-node-builtins",
        setup: (build) => {
          build.onResolve({ filter: builtin }, (args) => {
            reached.push(`${args.importer.slice(root.length + 1)} -> ${args.path}`);
            return { path: args.path, external: true };
          });
        },
      },
    ],
  });
  expect(result.logs.filter((log) => log.level === "error").map(String)).toEqual([]);
  return reached;
};

const componentModules = Array.from(new Bun.Glob("component/*.ts").scanSync({ cwd: root })).sort();

test("what a Convex bundle reaches of the platform imports no Node builtin", async () => {
  expect(componentModules).toContain("component/worker.ts");
  expect(await builtinsReachedFrom(["src/index.ts", ...componentModules, "worker/worker.ts", "worker/platform-client.ts"])).toEqual([]);
});

test("sees the builtins git-workspace.ts imports, so the check above can fail", async () => {
  expect(await builtinsReachedFrom(["worker/git-workspace.ts"])).toEqual(
    expect.arrayContaining(["worker/git-workspace.ts -> node:fs", "worker/git-workspace.ts -> node:path"]),
  );
});
