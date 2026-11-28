/**
 * ONE PAGE FOR EVERY WORKFLOW. Alex, 2026-11-21: "a workflow is a workflow. stop building bespoke pages", and "why does only
 * the decompile workflow sub view have a graph?".
 *
 *   1. The top (made of workflows), a part (made of workflows, used as a step) and a leaf (on its queue) render the same
 *      sections in the same order, each with a box for every one of its steps, each box with its description in words.
 *   2. A workflow that declares no graph still has one: its steps in their declared order, from the run's start to its end,
 *      and ELK lays every edge of it out.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Effect, Schema } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { createWorkflowPlatform, RUN_ENDS, RUN_STARTS, sqliteStorage, type WorkflowFigures } from './index';
import { layOut } from './dashboard/workflow-dag';
import { SYSTEM_WORKFLOW_WORDS, WorkflowPage, type WorkflowsPageData } from './dashboard/workflows-dashboard';

const scratch = path.join(import.meta.dir, '..', '.scratch', `workflow-page-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const budgetsFile = path.join(scratch, 'budgets.db');
new Database(budgetsFile, { create: true }).exec('CREATE TABLE workflow_budgets (workflow TEXT PRIMARY KEY, budget INTEGER NOT NULL, runs INTEGER, changed_at REAL NOT NULL)');
new Database(path.join(scratch, 'engine.db'), { create: true })
  .exec('CREATE TABLE cluster_messages (request_id INTEGER, entity_type TEXT, entity_id TEXT, tag TEXT, processed INTEGER NOT NULL DEFAULT 0); CREATE TABLE cluster_replies (request_id INTEGER, payload TEXT);');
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
const { defineStep, defineWorkflow, defineWorkflowStep, graphOfFeeds } = platform.steps;
const run = { payload: { run: Schema.String }, idempotencyKey: ({ run: r }: { readonly run: string }) => r, success: Schema.Void, error: Schema.String };

const PICK = defineStep({ name: 'Pick a page', runs: 'deterministic', description: 'Takes the first page of its queue.', at: import.meta.path, success: Schema.String });
const WRITE = defineStep({ name: 'Write the page', runs: 'agentic', model: 'test-model', description: 'An agent writes the page it took.', at: import.meta.path, success: Schema.String });
// The leaf: a workflow on its queue that declares no graph.
defineWorkflow({ item: 'page', finishedWord: 'done', at: import.meta.path, description: 'Writes pages.', steps: () => [PICK, WRITE], items: () => Effect.succeed(['a']), outcomes: () => [] })('Page writing', run);
const madeOf = (name: string, steps: ReadonlyArray<string>, mainStep?: string) =>
  defineWorkflow({ item: null, at: import.meta.path, description: `${name}.`, steps: () => steps.map(defineWorkflowStep), graph: () => graphOfFeeds(steps), ...(mainStep === undefined ? {} : { mainStep }) })(name, run);
madeOf('Page part', ['Page writing'], 'Page writing');
madeOf('Page project', ['Page part']);
// A workflow on no item that a run of another starts as a step: its tasks are that workflow's, passing through it.
const CHECK = defineStep({ name: 'Check', runs: 'deterministic', description: 'Checks the page.', at: import.meta.path, success: Schema.String });
const Checking = defineWorkflow({ item: null, at: import.meta.path, description: 'Checks a page.', steps: () => [CHECK] })('Page check', run);
const CHECKING = platform.steps.defineSubWorkflow({ workflow: Checking, at: import.meta.path, success: Schema.Void });
defineWorkflow({ item: 'page', finishedWord: 'done', at: import.meta.path, description: 'Reviews pages.', steps: () => [CHECKING], items: () => Effect.succeed(['a']), outcomes: () => [] })('Page review', run);

const now = Date.now() / 1000;
const read = async () => {
  const view = await Effect.runPromise(platform.view({ now, top: 'Page project' }));
  const data: WorkflowsPageData = { view, runsNow: [], cpu: { limit: 1, use: null } };
  const figuresOf = async (workflow: string): Promise<WorkflowFigures> => (await Effect.runPromise(platform.figures({ workflow, now, hours: 24 })))!;
  return { data, figuresOf };
};

/** A page as a reader's browser gets it from the server, with its workflow's figures read. */
const page = async (at: ReadonlyArray<string>, workflow: string) => {
  const { data, figuresOf } = await read();
  const html = renderToStaticMarkup(<WorkflowPage data={data} figures={{ data: await figuresOf(workflow), error: null }} path={at} hrefOf={(p) => `/${p.join('/')}`} now={now} />);
  return {
    sections: [...html.matchAll(/data-section="([^"]+)"/g)].map((m) => m[1]),
    boxes: [...html.matchAll(/data-step="([^"]+)" class="wp-node"/g)].map((m) => m[1]),
    descriptions: [...html.matchAll(/<p class="wp-node-what">([^<]*)<\/p>/g)].map((m) => m[1]),
  };
};

test('1. the top, a part and a leaf render the same sections in the same order, a box for each step with its description', async () => {
  const top = await page([], 'Page project');
  const part = await page(['Page part'], 'Page part');
  const leaf = await page(['Page part', 'Page writing'], 'Page writing');
  const sections = ['Tasks', 'Runs', 'Limits', 'Steps', 'Tasks over time', 'Blocked, by reason', 'Queued, needing an agent', 'What its runs gave', 'Where runs stopped'];
  expect({ top: top.sections, part: part.sections, leaf: leaf.sections }).toEqual({ top: sections, part: sections, leaf: sections });
  expect({ top: top.boxes, part: part.boxes, leaf: leaf.boxes }).toEqual({ top: ['Page part'], part: ['Page writing'], leaf: ['Pick a page', 'Write the page'] });
  expect(leaf.descriptions).toEqual(['Takes the first page of its queue.', 'An agent writes the page it took.']);
});

test("1b. a top-level page shows the platform's own workflows apart, in words, with their run limits; a part's page does not; and one's own page says it is the platform's", async () => {
  const { data, figuresOf } = await read();
  const render = async (at: ReadonlyArray<string>, workflow: string) =>
    renderToStaticMarkup(<WorkflowPage data={data} figures={{ data: await figuresOf(workflow), error: null }} path={at} hrefOf={(p) => `/${p.join('/')}`} now={now} />);
  const top = await render([], 'Page project');
  const block = top.slice(top.indexOf('data-platform-workflows'));
  expect(block).toContain('<h3 class="wp-h3">Platform workflows</h3>');
  expect(block).toContain('<a href="/Retention">Retention</a>');
  expect(block).toContain(SYSTEM_WORKFLOW_WORDS);
  expect(block).toContain('data-counts="runs"');
  expect(block).toContain('no limit');
  expect(block).toContain('10,000 runs');
  expect(await render(['Page part'], 'Page part')).not.toContain('data-platform-workflows');
  const own = await render(['Retention'], 'Retention');
  expect({ words: own.includes(SYSTEM_WORKFLOW_WORDS), block: own.includes('data-platform-workflows') }).toEqual({ words: true, block: false });
});

test('2. a workflow that declares no graph has its steps in their declared order, and every edge of it is laid out', async () => {
  const { figuresOf } = await read();
  const figures = await figuresOf('Page writing');
  expect({ declared: figures.graph.declared, edges: figures.graph.edges.map((e) => `${e.from} > ${e.to}`) })
    .toEqual({ declared: false, edges: [`${RUN_STARTS} > Pick a page`, 'Pick a page > Write the page', `Write the page > ${RUN_ENDS}`] });
  const laid = await layOut({ graph: figures.graph, heightOf: () => 80 });
  expect({ boxes: [...laid.boxes.keys()], edges: laid.edges.filter((e) => e.points.length >= 2).length })
    .toEqual({ boxes: [RUN_STARTS, 'Pick a page', 'Write the page', RUN_ENDS], edges: 3 });
  // Down the page: each box below the one before it.
  const ys = [RUN_STARTS, 'Pick a page', 'Write the page', RUN_ENDS].map((b) => laid.boxes.get(b)!.y);
  expect(ys).toEqual([...ys].sort((a, b) => a - b));
});

/** Each addition of calls on a page, as its rows read: "1 in progress, 1 failed, 3 done, 5 calls, 24 h". */
const callsBars = (html: string): ReadonlyArray<string> =>
  [...html.matchAll(/<table class="wp-sum" data-counts="calls">(.*?)<\/table>/g)]
    .map((m) => [...m[1]!.matchAll(/class="wp-sum-n">([^<]*)<\/td><td class="wp-sum-label">([^<]*)</g)].map((x) => `${x[1]} ${x[2]}`).join(', '));

test('3. a workflow run as a step of another shows that workflow\'s calls of it as a bar, on its box there and on its own page alike', async () => {
  const { data, figuresOf } = await read();
  const cost = { calls: 5, failed: 1, open: 1, seconds: 10, inputTokens: 0, outputTokens: 0, cpuSeconds: 1, compiles: 0, items: 5 };
  const parent = await figuresOf('Page review');
  const onParent = renderToStaticMarkup(<WorkflowPage data={data} figures={{ data: { ...parent, steps: parent.steps.map((s) => (s.name === 'Page check' ? { ...s, cost } : s)) }, error: null }} path={['Page review']} hrefOf={(p) => `/${p.join('/')}`} now={now} />);
  const own = await figuresOf('Page check');
  expect(own.passingThrough).toEqual([{ workflow: 'Page review', step: 'Page check', cost: null }]);
  const onItsOwn = renderToStaticMarkup(<WorkflowPage data={data} figures={{ data: { ...own, passingThrough: [{ ...own.passingThrough[0]!, cost }] }, error: null }} path={['Page review', 'Page check']} hrefOf={(p) => `/${p.join('/')}`} now={now} />);
  const bar = '1 in progress, 1 failed, 3 done, 5 calls, 24 h';
  expect({ onParent: callsBars(onParent), onItsOwn: callsBars(onItsOwn) }).toEqual({ onParent: [bar], onItsOwn: [bar] });
});

/** Where a page says it is: its path's links and its last part, its title, and the other top-level workflows it names. */
const whereItIs = async (at: ReadonlyArray<string>, workflow: string) => {
  const { data, figuresOf } = await read();
  const html = renderToStaticMarkup(<WorkflowPage data={data} figures={{ data: await figuresOf(workflow), error: null }} path={at} hrefOf={(p) => `/${p.join('/')}`} now={now} />);
  const nav = /<nav class="wp-crumbs"[^>]*>(.*?)<\/nav>/.exec(html)?.[1] ?? '';
  return {
    links: [...nav.matchAll(/<a href="([^"]*)">([^<]*)<\/a>/g)].map((m) => `${m[2]} ${m[1]}`),
    here: /<span class="wp-crumb-here"[^>]*>([^<]*)<\/span>/.exec(nav)?.[1] ?? null,
    title: /<h2 class="wp-title">Workflow: <!-- -->([^<]*)/.exec(html)?.[1] ?? /<h2 class="wp-title">Workflow: ([^<]*)/.exec(html)?.[1] ?? null,
    others: /<p class="wp-line wp-others">Other top-level workflows: (.*?)<\/p>/.exec(html)?.[1]?.replace(/<[^>]*>/g, '') ?? null,
  };
};

test('4. every page says its path from the top, every part a link but its own, then its title, and names no other workflow but other top-level ones', async () => {
  expect(await whereItIs([], 'Page project')).toEqual({ links: [], here: 'Page project', title: 'Page project', others: 'Page review' });
  expect(await whereItIs(['Page part'], 'Page part')).toEqual({ links: ['Page project /'], here: 'Page part', title: 'Page part', others: null });
  expect(await whereItIs(['Page part', 'Page writing'], 'Page writing')).toEqual({ links: ['Page project /', 'Page part /Page part'], here: 'Page writing', title: 'Page writing', others: null });
  // Another top-level workflow's page names the project's top among the others, never itself.
  expect(await whereItIs(['Page review'], 'Page review')).toEqual({ links: [], here: 'Page review', title: 'Page review', others: 'Page project' });
});

/** Each addition of tasks on a page, as its rows read: "3 queued, 1 in progress, 0 blocked, 6 done, 10 tasks in Page writing". */
const tasksBars = (html: string): ReadonlyArray<string> =>
  [...html.matchAll(/<table class="wp-sum" data-counts="tasks">(.*?)<\/table>/g)]
    .map((m) => [...m[1]!.matchAll(/class="wp-sum-n">([^<]*)<\/td><td class="wp-sum-label">([^<]*)</g)].map((x) => `${x[1]} ${x[2]}`).join(', '));

test("5. a workflow made of workflows shows its main step's tasks, named as that step's, on its box and on its own page; one naming none says its tasks are its steps'", async () => {
  const { data: read0, figuresOf } = await read();
  const counted = { queued: 3, 'in progress': 1, blocked: 0, done: 6 };
  const data: WorkflowsPageData = { ...read0, view: { ...read0.view, workflows: read0.view.workflows.map((w) => (w.name === 'Page writing' ? { ...w, queue: counted } : w)) } };
  expect(data.view.workflows.find((w) => w.name === 'Page part')?.startsOn).toEqual({ kind: 'its steps', mainStep: 'Page writing' });
  const render = async (at: ReadonlyArray<string>, workflow: string) =>
    renderToStaticMarkup(<WorkflowPage data={data} figures={{ data: await figuresOf(workflow), error: null }} path={at} hrefOf={(p) => `/${p.join('/')}`} now={now} />);
  const bar = '3 queued (0 need agent), 1 in progress, 0 blocked, 6 done, 10 tasks in Page writing';
  const top = await render([], 'Page project');
  const part = await render(['Page part'], 'Page part');
  // The top's Tasks section (before its first box) names no main step; the part's box on it, and the part's own page, show Page writing's.
  expect({ topOwn: top.slice(0, top.indexOf('data-step=')).includes('data-counts="tasks"'), top: tasksBars(top), part: tasksBars(part).slice(0, 1) })
    .toEqual({ topOwn: false, top: [bar], part: [bar] });
  expect(top).toContain("Its tasks are its steps&#x27;, each counted under its own workflow.");
});
