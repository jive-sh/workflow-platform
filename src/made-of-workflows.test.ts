/**
 * A WORKFLOW MADE OF WORKFLOWS (`steps.ts` `defineWorkflowStep`): one concept at every depth. Alex, 2026-11-21: "just one
 * fucking workflow that has steps some of which can be other workflows". A project's top is such a workflow, declared like
 * any other; each of its steps is a workflow on its own trigger, which keeps its own runs and limits, and the workflow above
 * has no runs of its own: its runs are its steps', added up.
 *
 *   1. Its step graph comes from what feeds what, declared once on the workflow fed (`graphOfFeeds`).
 *   2. A page's view enters at the declared top, lists the other workflows no workflow has as a step, and says a workflow
 *      made of workflows starts on its steps; each step keeps its own limits and trigger.
 *   3. Its runs and agents now are its steps', added up at every depth.
 *   4. A main step it names (`mainStep`, whose tasks its box shows) is one of its steps, or its definition is refused.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Effect, Schema } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkflowPlatform, RUN_ENDS, RUN_STARTS, runsNow, sqliteStorage } from './index';
import { SET_WORKFLOW_BUDGET_SQL, SET_WORKFLOW_RUNS_SQL } from './storage/budgets';

const scratch = path.join(import.meta.dir, '..', '.scratch', `made-of-workflows-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const budgetsFile = path.join(scratch, 'budgets.db');
const budgetsDb = new Database(budgetsFile, { create: true });
budgetsDb.exec('CREATE TABLE workflow_budgets (workflow TEXT PRIMARY KEY, budget INTEGER NOT NULL, runs INTEGER, changed_at REAL NOT NULL)');
const engineDb = new Database(path.join(scratch, 'engine.db'), { create: true });
engineDb.exec('CREATE TABLE cluster_messages (request_id INTEGER, entity_type TEXT, entity_id TEXT, tag TEXT, processed INTEGER NOT NULL DEFAULT 0); CREATE TABLE cluster_replies (request_id INTEGER, payload TEXT);');
const processes = { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true };
const platform = createWorkflowPlatform<never>({
  project: {
    sourceRoot: scratch, tree: { root: scratch, snapshots: path.join(scratch, 'snapshots'), notTree: [] },
    texts: { write: () => '', read: () => '' },
    runLightNow: () => ({ code: 0, stdout: '', stdoutBytes: new Uint8Array(), stderr: '' }),
    processes, stepRecordVariable: 'TEST_STEP_RECORD', isTransientFailure: () => false, cpu: { limit: () => 1, newestUse: () => null },
  },
  storage: sqliteStorage({ stepRecordsFile: () => path.join(scratch, 'records.db'), engineFile: () => path.join(scratch, 'engine.db'), budgetsFile: () => budgetsFile, processes }),
});
const { defineStep, defineWorkflow, defineWorkflowStep, graphOfFeeds, oneStepWorkflow } = platform.steps;
const run = { payload: { run: Schema.String }, idempotencyKey: ({ run: r }: { readonly run: string }) => r, success: Schema.Void, error: Schema.String };

// Two workflows on their queues, the second fed by the first, and one on a timer.
const WRITE = defineStep({ name: 'Write', runs: 'agentic', model: 'test-model', description: 'An agent writes.', at: import.meta.path, success: Schema.String });
const CHECK = defineStep({ name: 'Check', runs: 'deterministic', description: 'Checks it.', at: import.meta.path, success: Schema.String });
for (const { name, step, fedBy } of [{ name: 'Draft', step: WRITE, fedBy: [] }, { name: 'Review', step: CHECK, fedBy: ['Draft'] }, { name: 'Publish', step: CHECK, fedBy: ['Review'] }]) {
  defineWorkflow({
    item: 'page', finishedWord: 'done', at: import.meta.path, description: `${name}s pages.`, steps: () => [step], fedBy,
    items: () => Effect.succeed(['a']), outcomes: () => [],
    graph: () => [{ from: RUN_STARTS, to: step.name, when: 'each run' }, { from: step.name, to: RUN_ENDS, when: 'always' }],
  })(name, run);
}
oneStepWorkflow({ description: 'Tidies.', stepDescription: 'Tidies.', at: import.meta.path }, 'Tidy', 'Tidy up', Schema.Void, Effect.void);
// The project: its top made of one part, which is made of the two; and a second outermost workflow beside it.
const madeOf = (name: string, steps: ReadonlyArray<string>, mainStep?: string) =>
  defineWorkflow({ item: null, at: import.meta.path, description: `${name}.`, steps: () => steps.map(defineWorkflowStep), graph: () => graphOfFeeds(steps), ...(mainStep === undefined ? {} : { mainStep }) })(name, run);
madeOf('Make pages', ['Draft', 'Review'], 'Draft');
madeOf('Whole project', ['Make pages']);
madeOf('Upkeep', ['Tidy', 'Publish']);
budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run('Draft', 3, Date.now() / 1000);
budgetsDb.query(SET_WORKFLOW_BUDGET_SQL).run('Draft', 2, Date.now() / 1000);

test('1. a workflow made of workflows has the step graph of what feeds what: work enters at the step none feeds and leaves at the one that feeds none', () => {
  expect(graphOfFeeds(['Draft', 'Review']).map((e) => `${e.from} > ${e.to}`)).toEqual([`${RUN_STARTS} > Draft`, 'Draft > Review', `Review > ${RUN_ENDS}`]);
  // A feed reaches through the workflows under a step: the part is fed where any workflow in it is.
  expect(graphOfFeeds(['Make pages', 'Publish']).map((e) => `${e.from} > ${e.to}`)).toEqual([`${RUN_STARTS} > Make pages`, 'Make pages > Publish', `Publish > ${RUN_ENDS}`]);
});

test('2. the view enters at the declared top, lists the other outermost workflows, and each step keeps its own trigger and limits', async () => {
  const view = await Effect.runPromise(platform.view({ now: Date.now() / 1000, top: 'Whole project' }));
  expect({ top: view.top.name, steps: view.top.steps.map((s) => `${s.name}: ${s.kind}`), outermost: view.outermost }).toEqual({ top: 'Whole project', steps: ['Make pages: sub-workflow'], outermost: ['Upkeep'] });
  const w = (name: string) => view.workflows.find((x) => x.name === name)!;
  expect({ startsOn: w('Make pages').startsOn, limits: w('Make pages').limits }).toEqual({ startsOn: { kind: 'its steps', mainStep: 'Draft' }, limits: null });
  expect(w('Whole project').startsOn).toEqual({ kind: 'its steps', mainStep: null });
  expect({ startsOn: w('Draft').startsOn, limits: w('Draft').limits }).toEqual({ startsOn: { kind: 'queue' }, limits: { agents: 2, runs: 3, runsSet: true, agentsSet: true } });
  const figures = await Effect.runPromise(platform.figures({ workflow: 'Whole project', now: Date.now() / 1000, hours: 1 }));
  expect(figures?.graph.edges.map((e) => `${e.from} > ${e.to}`)).toEqual([`${RUN_STARTS} > Make pages`, `Make pages > ${RUN_ENDS}`]);
});

test('3. its runs and agents now are its steps\', added up at every depth', () => {
  const unfinished = [{ workflow: 'Draft', run: 'd1' }, { workflow: 'Draft', run: 'd2' }, { workflow: 'Review', run: 'r1' }];
  const newest = [
    { run: 'd1', step: 'Write', agent: 1, ended: null, waiting: null },
    { run: 'd2', step: 'Pick', agent: 0, ended: null, waiting: null },
    { run: 'r1', step: 'Check', agent: 0, ended: null, waiting: null },
  ];
  // Only d1 holds an agent claim: d2, at its Pick, has none yet.
  const now = runsNow({ declared: platform.steps.declaredWorkflows(), unfinished, newest, claims: [{ run: 'd1', agents: 1 }] } as unknown as Parameters<typeof runsNow>[0]);
  const of = (name: string) => now.find((w) => w.workflow === name)!;
  expect({ runs: of('Make pages').runs, onAgents: of('Make pages').onAgents, steps: of('Make pages').steps.map((s) => `${s.step}: ${s.inStep}`) }).toEqual({ runs: 3, onAgents: 1, steps: ['Draft: 2', 'Review: 1'] });
  expect({ runs: of('Whole project').runs, onAgents: of('Whole project').onAgents }).toEqual({ runs: 3, onAgents: 1 });
});

test('4. a main step that is not one of its steps is refused as it is defined', () => {
  expect(() => madeOf('Odd part', ['Draft'], 'Review')).toThrow("Odd part's main step Review is not one of its steps, each a workflow on its own trigger");
});
