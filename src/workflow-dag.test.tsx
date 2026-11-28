/**
 * STEPS THAT FEED NO OTHER STEP ARE DRAWN IN A GRID, their lines said once in words. Upkeep's 28 steps, 26 of them on their
 * own trigger, were one row 6,146 px wide with 54 lines that all said "on its own trigger" or "what it finishes leaves
 * here" (decided as the default in effect, 2026-11-24, while Alex had not yet answered the choice between a grid and one row).
 *
 *   1. Two or more such steps whose lines read the same go in a grid; the steps that feed each other keep their lines.
 *   2. A step on its own, and steps whose lines read differently, keep their lines.
 *   3. The page draws the grid with the sentence and every grid step's box, and lays out only what is left.
 */
import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { RUN_ENDS, RUN_STARTS } from './graph';
import { layOut, standAloneSteps, standAloneWords, WorkflowDag } from './dashboard/workflow-dag';
import type { WorkflowGraph } from './views/step-graph';

const step = (name: string) => ({ name, runs: null, description: '', workflow: null });
const edge = (from: string, to: string, when: string, runs = 0) => ({ from, to, when, runs });
const onItsOwn = (name: string) => [edge(RUN_STARTS, name, 'on its own trigger'), edge(name, RUN_ENDS, 'what it finishes leaves here')];
const graphOf = (input: { readonly steps: ReadonlyArray<string>; readonly edges: WorkflowGraph['edges'] }): WorkflowGraph =>
  ({ workflow: 'Upkeep', declared: true, steps: input.steps.map(step), edges: input.edges, undeclared: [] });

/** Upkeep's shape: Full byte check feeds Compiler host, and every other step is on its own trigger. */
const upkeep = graphOf({
  steps: ['Closability', 'Full byte check', 'Compiler host', 'Prune logs', 'Reaper'],
  edges: [
    edge(RUN_STARTS, 'Closability', 'on its own trigger'), edge(RUN_STARTS, 'Full byte check', 'on its own trigger'),
    edge(RUN_STARTS, 'Prune logs', 'on its own trigger'), edge(RUN_STARTS, 'Reaper', 'on its own trigger'),
    edge('Full byte check', 'Compiler host', "its results become Compiler host's tasks"),
    edge('Closability', RUN_ENDS, 'what it finishes leaves here'), edge('Compiler host', RUN_ENDS, 'what it finishes leaves here'),
    edge('Prune logs', RUN_ENDS, 'what it finishes leaves here'), edge('Reaper', RUN_ENDS, 'what it finishes leaves here'),
  ],
});

test('1. steps on their own trigger go in one grid; the two that feed each other keep their three lines', () => {
  const { grids, drawn } = standAloneSteps(upkeep);
  expect({
    grids: grids.map((g) => g.steps),
    drawnSteps: drawn.steps.map((s) => s.name),
    drawnEdges: drawn.edges.map((e) => `${e.from} > ${e.to}`),
    words: grids.map(standAloneWords),
  }).toEqual({
    grids: [['Closability', 'Prune logs', 'Reaper']],
    drawnSteps: ['Full byte check', 'Compiler host'],
    drawnEdges: [`${RUN_STARTS} > Full byte check`, 'Full byte check > Compiler host', `Compiler host > ${RUN_ENDS}`],
    words: ["These 3 steps feed no other step and no step feeds them, so they are drawn without lines. Into each from the run's start: on its own trigger. Out of each to the run's end: what it finishes leaves here."],
  });
});

test.each([
  { name: 'a workflow of one step, in its declared order', graph: graphOf({ steps: ['Pick a page'], edges: [edge(RUN_STARTS, 'Pick a page', ''), edge('Pick a page', RUN_ENDS, '')] }) },
  {
    name: "two steps each with its own condition (Repair names')",
    graph: graphOf({
      steps: ['Rename', 'Book names'],
      edges: [
        edge(RUN_STARTS, 'Rename', 'a failed proof waits for the repair'), edge(RUN_STARTS, 'Book names', 'no failed proof waits', 73),
        edge('Rename', RUN_ENDS, 'always'), edge('Book names', RUN_ENDS, 'always', 73),
      ],
    }),
  },
  {
    name: 'two steps with the same condition but different runs taken',
    graph: graphOf({ steps: ['A', 'B'], edges: [edge(RUN_STARTS, 'A', 'always', 2), edge(RUN_STARTS, 'B', 'always'), edge('A', RUN_ENDS, 'always', 2), edge('B', RUN_ENDS, 'always')] }),
  },
  { name: 'a chain', graph: graphOf({ steps: ['A', 'B'], edges: [edge(RUN_STARTS, 'A', ''), edge('A', 'B', ''), edge('B', RUN_ENDS, '')] }) },
])('2. $name keeps every line', ({ graph }) => {
  const { grids, drawn } = standAloneSteps(graph);
  expect({ grids: grids.length, drawn }).toEqual({ grids: 0, drawn: { steps: graph.steps, edges: graph.edges } });
});

test('3. the page draws every grid step\'s box under the sentence, and lays out only the rest', async () => {
  const box = (name: string) => ({ href: `/Upkeep/${name}`, title: name, body: <p>{`body of ${name}`}</p> });
  const html = renderToStaticMarkup(<WorkflowDag graph={upkeep} box={box} />);
  const grid = html.slice(html.indexOf('data-stand-alone-steps'));
  expect({
    sentence: grid.includes('These 3 steps feed no other step'),
    inGrid: [...grid.matchAll(/data-step="([^"]*)"/g)].map((m) => m[1]),
    bodies: ['Closability', 'Prune logs', 'Reaper'].every((n) => grid.includes(`body of ${n}`) && grid.includes(`href="/Upkeep/${n}"`)),
  }).toEqual({ sentence: true, inGrid: ['Closability', 'Prune logs', 'Reaper'], bodies: true });
  const laid = await layOut({ graph: standAloneSteps(upkeep).drawn, heightOf: () => 80 });
  expect({ boxes: [...laid.boxes.keys()], lines: laid.edges.length }).toEqual({ boxes: [RUN_STARTS, 'Full byte check', 'Compiler host', RUN_ENDS], lines: 3 });
});

test('3b. a workflow whose every step is on its own trigger has only the grid, no frame and no run start or end box', () => {
  const all = graphOf({ steps: ['Byte coverage', 'Decompile', 'Bank closest trials'], edges: ['Byte coverage', 'Decompile', 'Bank closest trials'].flatMap(onItsOwn) });
  const html = renderToStaticMarkup(<WorkflowDag graph={all} box={(name) => ({ href: null, title: name, body: null })} />);
  expect({ frame: html.includes('wp-dag-scroll'), ends: html.includes(RUN_STARTS) || html.includes(RUN_ENDS), steps: [...html.matchAll(/data-step="([^"]*)"/g)].map((m) => m[1]) })
    .toEqual({ frame: false, ends: false, steps: ['Byte coverage', 'Decompile', 'Bank closest trials'] });
});
