/**
 * THE PLATFORM KNOWS NO PROJECT: every import in its source is its own file, effect, Bun or Node. A project's facts reach it
 * only through `WorkflowProject` and `WorkflowStorage`, so it can move and be published on its own.
 *
 * ITS DASHBOARD RUNS IN A BROWSER: it imports React, which the host page brings, its own files, the dependency-free graph
 * constants, and other modules' types only, so no store, Bun or effect reaches a page's bundle.
 */
import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const SRC = import.meta.dir;
const PACKAGE = path.dirname(SRC);
// In `src/`, which the npm release ships whole. Its components are `.tsx` files and a stylesheet, which the build, compiling
// `src/**/*.ts` with no JSX, leaves as source for the host page's bundler; its `.ts` files hold no JSX and name no `.tsx`.
const DASHBOARD = path.join(SRC, 'dashboard') + path.sep;
const ALLOWED = /^(effect(\/.*)?|bun:.+|node:.+)$/;
/** React, and ELK, which lays a workflow's steps out (`workflow-dag.tsx`): both the host page brings. */
const ALLOWED_IN_DASHBOARD = /^(react(\/.*)?|elkjs\/lib\/elk\.bundled\.js)$/;
/** A test may also run the engine on a real SQL client (`storage/contention.test.ts`), and render a page as a server does (`workflow-page.test.tsx`): devDependencies only. */
const ALLOWED_IN_TESTS = /^(@effect\/sql-sqlite-bun|react-dom\/server)$/;
/** What a dashboard file may import for its values, beside its own folder. */
const DASHBOARD_MAY_RUN = [path.join(SRC, 'graph'), path.join(SRC, 'views', 'format')];

const sourceFiles = (dir: string): ReadonlyArray<string> =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sourceFiles(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : []));

/** Every module a file names, and whether it names it for its types only. */
const imports = (text: string): ReadonlyArray<{ readonly spec: string; readonly typeOnly: boolean }> =>
  [...text.matchAll(/(import|export)\s+(type\s+)?(?:[^'";]*?\s+from\s+)?'([^']+)'|import\s*\(\s*'([^']+)'/g)].map((m) => ({ spec: m[3] ?? m[4]!, typeOnly: m[2] !== undefined }));

/** What is wrong with one import of one file; none when it is allowed. */
const fault = (file: string, i: { readonly spec: string; readonly typeOnly: boolean }): string | null => {
  const at = `${path.relative(PACKAGE, file)}: ${i.spec}`;
  const inDashboard = file.startsWith(DASHBOARD);
  if (!i.spec.startsWith('.')) {
    if (inDashboard) return ALLOWED_IN_DASHBOARD.test(i.spec) ? null : at;
    return ALLOWED.test(i.spec) || (/\.test\.tsx?$/.test(file) && ALLOWED_IN_TESTS.test(i.spec)) ? null : at;
  }
  const target = path.resolve(path.dirname(file), i.spec);
  if (!target.startsWith(SRC + path.sep)) return at;
  if (!inDashboard || i.typeOnly || target.startsWith(DASHBOARD) || DASHBOARD_MAY_RUN.includes(target)) return null;
  return `${at} (a dashboard file imports it for its values)`;
};

test("every import is the package's own file, effect, Bun or Node; the dashboard's, React, its own files and types", () => {
  // This file names outside imports on purpose, in the checks of the check.
  const faults = sourceFiles(SRC).filter((file) => file !== import.meta.path).flatMap((file) =>
    imports(fs.readFileSync(file, 'utf8')).flatMap((i) => { const f = fault(file, i); return f === null ? [] : [f]; }));
  expect(faults).toEqual([]);
});

test('the check finds an import from outside the package, and a dashboard file running a store', () => {
  const service = `import { x } from '../../aoe2-in-browser/decomp-service/src/modules';`;
  expect(imports(service).map((i) => fault(path.join(SRC, 'steps.ts'), i))).toEqual(['src/steps.ts: ../../aoe2-in-browser/decomp-service/src/modules']);
  const store = `import { sqliteStore } from '../storage/sqlite-store';`;
  expect(imports(store).map((i) => fault(path.join(DASHBOARD, 'x.tsx'), i))).toEqual(['src/dashboard/x.tsx: ../storage/sqlite-store (a dashboard file imports it for its values)']);
  expect(imports(`import type { StepRecords } from '../storage/step-records';`).map((i) => fault(path.join(DASHBOARD, 'x.tsx'), i))).toEqual([null]);
  // The build compiles every `.ts` under `src/` with no JSX, so a dashboard `.ts` file (`queue-table.ts`, the logic a test
  // reads without a page) names no `.tsx`: one that did would fail the build, as it fails the typecheck.
  const namesATsx = sourceFiles(DASHBOARD).filter((file) => file.endsWith('.ts')).flatMap((file) =>
    imports(fs.readFileSync(file, 'utf8')).filter((i) => i.spec.startsWith('.') && fs.existsSync(`${path.resolve(path.dirname(file), i.spec)}.tsx`)).map((i) => `${path.relative(PACKAGE, file)}: ${i.spec}`));
  expect(namesATsx).toEqual([]);
});
