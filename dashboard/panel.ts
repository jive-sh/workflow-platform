// The panel beside a workflow's diagram: the tasks at the step or line that was clicked, and for a step its access, its
// stats and its latest finished runs with links to their transcripts. Every value is in words and numbers, never colour
// alone.
import { Option } from "effect";
import { dollars, duration, millions, number } from "./words";

/** The tasks at one place (a queue or a step), in queue order (oldest first). */
export interface PlaceTasks {
  readonly total: number;
  /** The first `tasks.length` of `total`, oldest first. */
  readonly tasks: ReadonlyArray<{
    readonly name: string;
    readonly enteredAt: number;
    readonly maybeLastNote: Option.Option<string>;
    /** Who holds a task in a step and which try it is, when known. */
    readonly maybeDetail: Option.Option<string>;
  }>;
}

/** What a step has done. */
export interface StepStats {
  readonly calls: number;
  /** None for a step that spends no tokens. */
  readonly maybeTokens: Option.Option<{ readonly input: number; readonly output: number }>;
  readonly timePerTaskMs: { readonly median: number; readonly p90: number };
  readonly endStates: ReadonlyArray<{ readonly end: string; readonly runs: number }>;
  /** Which runs the figures cover, in words. */
  readonly over: string;
  /** Where a figure comes from when it is not the step's own record, in words. */
  readonly notes: ReadonlyArray<string>;
}

/** One finished run of a step, as the panel lists it: whose task, how it ended, what it spent, and links to its transcripts. */
export interface StepRun {
  readonly taskName: string;
  readonly call: number;
  readonly endedAt: number;
  readonly maybeEndState: Option.Option<string>;
  /** Why the run failed, when it did. */
  readonly maybeError: Option.Option<string>;
  readonly maybeAgent: Option.Option<string>;
  readonly maybeModelChoice: Option.Option<{ readonly model: string; readonly connector: string }>;
  /** None for a step with no agent. */
  readonly maybeTokens: Option.Option<number>;
  readonly maybeCostUsd: Option.Option<number>;
  /** The run's transcripts, each with its address where this page can open it. */
  readonly transcripts: ReadonlyArray<{ readonly name: string; readonly maybeHref: Option.Option<string> }>;
}

/** The latest finished runs of a step, and which runs they are, in words. */
export interface StepRuns {
  readonly runs: ReadonlyArray<StepRun>;
  readonly from: string;
}

export const escape = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

const noteOf = (maybeLastNote: Option.Option<string>): string =>
  Option.match(maybeLastNote, { onNone: () => "No note yet", onSome: (note) => `Last note: ${escape(note)}` });

const taskList = (place: PlaceTasks, now: number, waiting: boolean): string => {
  if (place.total === 0) return `<p class="jive-empty">No tasks ${waiting ? "waiting here" : "in this step"} now.</p>`;
  const rows = place.tasks
    .map(
      (task, index) => `<li>
        <div class="jive-task-head"><span class="jive-task-name">${waiting ? `${index + 1}. ` : ""}${escape(task.name)}</span>
          <span class="jive-task-age">${waiting ? "waiting" : "running"} ${duration(now - task.enteredAt)}</span></div>
        ${Option.match(task.maybeDetail, { onNone: () => "", onSome: (detail) => `<div class="jive-task-note">${escape(detail)}</div>` })}
        <div class="jive-task-note">${noteOf(task.maybeLastNote)}</div>
      </li>`,
    )
    .join("");
  const more = place.total - place.tasks.length;
  return `<ol class="jive-tasks">${rows}</ol>${more > 0 ? `<p class="jive-more">and ${number(more)} more, in queue order</p>` : ""}`;
};

const extraLines = (lines: ReadonlyArray<string>): string => lines.map((line) => `<p class="jive-sub">${escape(line)}</p>`).join("");

const statsBlock = (stats: StepStats): string => {
  const ended =
    stats.endStates.length === 0
      ? "<li>none yet</li>"
      : stats.endStates.map((end) => `<li>${escape(end.end)}: ${number(end.runs)} ${end.runs === 1 ? "run" : "runs"}</li>`).join("");
  const tokens = Option.match(stats.maybeTokens, {
    onNone: () => "none (no agent)",
    onSome: ({ input, output }) => `${millions(input + output)} tokens (${millions(input)} in, ${millions(output)} out)`,
  });
  const notes = extraLines(stats.notes);
  return `<h3>Stats, ${escape(stats.over)}</h3>
    <dl class="jive-stats">
      <dt>Calls</dt><dd>${number(stats.calls)}</dd>
      <dt>Token spend</dt><dd>${tokens}</dd>
      <dt>Time per task</dt><dd>median ${duration(stats.timePerTaskMs.median)}, 90th percentile ${duration(stats.timePerTaskMs.p90)}</dd>
      <dt>Ended as</dt><dd><ul class="jive-ends">${ended}</ul></dd>
    </dl>${notes}`;
};

/** The latest finished runs of a step, newest first: each with its task, try, end state, agent, tokens, cost and a link to each transcript. */
const runsBlock = (input: StepRuns, now: number): string => {
  if (input.runs.length === 0) return `<h3>Latest finished runs</h3><p class="jive-empty">No finished run yet. ${escape(input.from)}</p>`;
  const rows = input.runs
    .map((run) => {
      const maybeFailed = Option.map(run.maybeError, (error) => `failed: ${escape(error)}`);
      const maybeEnded = Option.map(run.maybeEndState, (endState) => `ended "${escape(endState)}"`);
      const ended = Option.getOrElse(
        Option.orElse(maybeFailed, () => maybeEnded),
        () => "ended with no end state",
      );
      const cost = Option.match(run.maybeCostUsd, { onNone: () => "cost not recorded", onSome: dollars });
      const spent = Option.match(run.maybeTokens, {
        onNone: () => "no agent, so no tokens or cost",
        onSome: (tokens) => `${millions(tokens)} tokens, ${cost}`,
      });
      const agent = Option.match(run.maybeAgent, { onNone: () => "not recorded", onSome: escape });
      const model = Option.match(run.maybeModelChoice, {
        onNone: () => "",
        onSome: (choice) => `<div>${escape(choice.model)} via ${escape(choice.connector)}</div>`,
      });
      const links =
        run.transcripts.length === 0
          ? "No transcript"
          : run.transcripts
              .map((file, index) => {
                const label = `transcript${run.transcripts.length === 1 ? "" : ` ${index + 1}`} (${escape(file.name)})`;
                return Option.match(file.maybeHref, {
                  onNone: () => `${label.charAt(0).toUpperCase()}${label.slice(1)}: not reachable from this page`,
                  onSome: (href) => `<a href="${escape(href)}" target="_blank" rel="noopener">Open ${label}</a>`,
                });
              })
              .join(" · ");
      return `<li>
        <div class="jive-task-head"><span class="jive-task-name">${escape(run.taskName)}, try ${number(run.call)}</span>
          <span class="jive-task-age">${duration(now - run.endedAt)} ago</span></div>
        <div>${ended}; agent: ${agent}; ${spent}</div>
        ${model}
        <div>${links}</div>
      </li>`;
    })
    .join("");
  return `<h3>Latest finished runs</h3><p class="jive-sub">${escape(input.from)}</p><ul class="jive-runs">${rows}</ul>`;
};

/** The tasks waiting for a step, on its lines and in the queue of those moved to it by hand, and how many were moved. */
export interface StepQueue {
  readonly moved: number;
  readonly place: PlaceTasks;
}

const queueBlock = ({ moved, place }: StepQueue, now: number): string =>
  `<h3>${number(place.total)} ${place.total === 1 ? "task" : "tasks"} waiting for this step, in the order it takes them</h3>
   <p class="jive-sub">${number(moved)} ${moved === 1 ? "task was" : "tasks were"} moved here by hand and ${moved === 1 ? "is" : "are"} waiting.</p>
   ${taskList(place, now, true)}`;

interface StepPanelInput {
  readonly name: string;
  readonly place: PlaceTasks;
  /** None says that no stats are recorded yet. */
  readonly maybeStats: Option.Option<StepStats>;
  readonly now: number;
  readonly extra: ReadonlyArray<string>;
  /** With none, the panel says nothing of runs. */
  readonly maybeRuns: Option.Option<StepRuns>;
}

/** A step's panel, and its queue when some of its tasks were moved to it by hand: with none, the panel says nothing of it. */
export const stepPanelWithQueue = (input: StepPanelInput & { readonly maybeQueue: Option.Option<StepQueue> }): string =>
  `<h2>Step: ${escape(input.name)}</h2>
   <h3>${number(input.place.total)} ${input.place.total === 1 ? "task" : "tasks"} in this step</h3>
   ${extraLines(input.extra)}
   ${taskList(input.place, input.now, false)}${Option.match(input.maybeQueue, { onNone: () => "", onSome: (queue) => queueBlock(queue, input.now) })}
   ${Option.match(input.maybeStats, { onNone: () => '<p class="jive-empty">No stats recorded for this step yet.</p>', onSome: statsBlock })}
   ${Option.match(input.maybeRuns, { onNone: () => "", onSome: (runs) => runsBlock(runs, input.now) })}`;

/** `extra`: more lines in words under the heading, such as the step's access, or where a sub-workflow step's tasks are inside it. */
export const stepPanel = (input: StepPanelInput): string => stepPanelWithQueue({ ...input, maybeQueue: Option.none() });

/** `extra` describes the line's guard and any limit on how often a task can take it. */
export const linePanel = (input: {
  readonly into: string;
  readonly from: string;
  readonly place: PlaceTasks;
  readonly now: number;
  readonly extra: ReadonlyArray<string>;
}): string =>
  `<h2>Queue into ${escape(input.into)}</h2>
   <p class="jive-sub">The line from ${escape(input.from)}</p>
   ${extraLines(input.extra)}
   <h3>${number(input.place.total)} ${input.place.total === 1 ? "task" : "tasks"} waiting, oldest first</h3>
   ${taskList(input.place, input.now, true)}`;
