import { join } from "node:path";

const COMPONENT = join(import.meta.dir, "../../component");

/** The component's module files, as Convex finds them. */
export const modulePaths = (): ReadonlyArray<string> => [...new Bun.Glob("**/*.ts").scanSync(COMPONENT)].sort();

/** Loads one of them by its path. */
export const loadModule = (path: string): Promise<unknown> => import(join(COMPONENT, path));

/** The component's own modules by path, as convex-test takes them, so a test runs the functions an organization installs. */
export const modules = Object.fromEntries(modulePaths().map((path) => [`./${path}`, () => loadModule(path)]));
