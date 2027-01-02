import { Option, type Types } from "effect";
import type { ActivityUsage } from "../activity";

/**
 * Something that can set each field of `Fields`. A step may change any of its task's fields, so what it returns fits when the
 * task has every field it changed and takes its value. Fields that aren't known by name can't be checked, and take any.
 */
export type FieldWriters<Fields> = string extends keyof Fields ? never : { readonly [Name in keyof Fields]-?: (value: Fields[Name]) => void };

/** A file as a step hands it over, before the organization's file store keeps it. */
export interface NewFile {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/**
 * What a step says it used that the worker cannot see: compiles outside the metered `ProgramBuild`, and usage it paid for.
 * The run keeps it as reported (`reported` on its record), apart from what the worker measured, and never adds it to the
 * run's spend, usage or statistics: a report that leaves out, repeats or overstates a measured charge changes no total.
 */
export interface StepUse {
  /**
   * @deprecated Ignored: the worker measures the CPU of the processes a step starts itself (`StepMeter`). It is still taken,
   * so that a step written against 8.0.0 or before compiles and runs as it is; `NOTHING_USED` sets it.
   */
  readonly childCpuSeconds: number;
  readonly compiles: number;
  readonly usage: ReadonlyArray<ActivityUsage>;
}
export const NOTHING_USED: StepUse = { childCpuSeconds: 0, compiles: 0, usage: [] };

/**
 * A write a step's run makes to another task (`writeTo`): fields (as stored, encoded by that task's workflow's schema) laid
 * over its own, files added to its own, and a note saying what was done.
 */
export interface OtherTaskWrite {
  readonly taskId: string;
  readonly note: string;
  /** The task's workflow. None is the step's own. */
  readonly maybeWorkflow: Option.Option<string>;
  readonly maybeFields: Option.Option<Readonly<Record<string, unknown>>>;
  readonly files: ReadonlyArray<NewFile>;
  /** The task or request event of its workflow that sends the task back once written, as a requeue does. */
  readonly maybeRequeue: Option.Option<{ readonly event: string }>;
}

/** What a step reports, by the fields it changed (`Changes`, as `FieldWriters` of them) and the items it lists. */
export interface StepReport<out EndState extends string, in Changes, out Listed> {
  readonly _tag: "StepOutcome";
  readonly endState: EndState;
  /** Holds only the type of what `maybeFields` may set. */
  readonly _Changes: Types.Contravariant<Changes>;
  readonly maybeFields: Option.Option<Readonly<Record<string, unknown>>>;
  readonly files: ReadonlyArray<NewFile>;
  readonly used: StepUse;
  readonly maybeNote: Option.Option<string>;
  readonly maybeFingerprint: Option.Option<string>;
  readonly maybeListed: Option.Option<ReadonlyArray<Listed>>;
  readonly others: ReadonlyArray<OtherTaskWrite>;
}

/** What a step of tasks with `Fields` may report: one of its end states, and what it changed of the task. Made with `outcome`. */
export type StepOutcome<EndState extends string, Fields> = StepReport<EndState, FieldWriters<Fields>, Fields>;

/**
 * What a step returns: the end state it ends in, with the task as it was. The `with…` functions add to it:
 * `pipe(Workflow.outcome("checked"), Workflow.withNote("ok"), Workflow.withFields({ machine }))`.
 */
export const outcome = <const EndState extends string>(endState: EndState): StepReport<EndState, unknown, never> => ({
  _tag: "StepOutcome",
  endState,
  _Changes: () => {},
  maybeFields: Option.none(),
  files: [],
  used: NOTHING_USED,
  maybeNote: Option.none(),
  maybeFingerprint: Option.none(),
  maybeListed: Option.none(),
  others: [],
});

/** Sets these fields of the task and leaves the others as they are. Where the step is defined, they have to be the task's own. */
export const withFields =
  <const Changed extends object>(changed: Changed) =>
  <EndState extends string, Changes, Listed>(
    outcome: StepReport<EndState, Changes, Listed>,
  ): StepReport<EndState, Changes & FieldWriters<Changed>, Listed> => ({
    ...outcome,
    maybeFields: Option.some({ ...Option.getOrElse(outcome.maybeFields, () => ({})), ...changed }),
  });

/** Adds files to the task's; one of a name it has takes its place. */
export const withFiles =
  (files: ReadonlyArray<NewFile>) =>
  <EndState extends string, Changes, Listed>(outcome: StepReport<EndState, Changes, Listed>): StepReport<EndState, Changes, Listed> => ({
    ...outcome,
    files: [...outcome.files, ...files],
  });

/** What the step has to say about the task, such as why it matched or what blocked it; kept on the step's run. */
export const withNote =
  (note: string) =>
  <EndState extends string, Changes, Listed>(outcome: StepReport<EndState, Changes, Listed>): StepReport<EndState, Changes, Listed> => ({
    ...outcome,
    maybeNote: Option.some(note),
  });

/** What the step read of its inputs, as one fingerprint; the step's next run is given it as `lastFingerprint`. */
export const withFingerprint =
  (fingerprint: string) =>
  <EndState extends string, Changes, Listed>(outcome: StepReport<EndState, Changes, Listed>): StepReport<EndState, Changes, Listed> => ({
    ...outcome,
    maybeFingerprint: Option.some(fingerprint),
  });

/**
 * What the step says it used that the worker cannot see, kept as reported beside the measured figures and never added to
 * them (`StepUse`): `withUsed({ ...Workflow.NOTHING_USED, compiles })`.
 */
export const withUsed =
  (used: StepUse) =>
  <EndState extends string, Changes, Listed>(outcome: StepReport<EndState, Changes, Listed>): StepReport<EndState, Changes, Listed> => ({
    ...outcome,
    used,
  });

/** From a step that syncs a declared item list (`syncList`): every item on it now, each as its task's fields. */
export const withListed =
  <const Item>(listed: ReadonlyArray<Item>) =>
  <EndState extends string, Changes, Listed>(outcome: StepReport<EndState, Changes, Listed>): StepReport<EndState, Changes, Item> => ({
    ...outcome,
    maybeListed: Option.some(listed),
  });

/**
 * Writes to other tasks, of workflows the step's `access.tasks.write` lists, applied with this outcome in one transaction. A
 * task in a step at that moment is skipped, and the run records it with why. A run that fails writes none.
 */
export const withOthers =
  (others: ReadonlyArray<OtherTaskWrite>) =>
  <EndState extends string, Changes, Listed>(outcome: StepReport<EndState, Changes, Listed>): StepReport<EndState, Changes, Listed> => ({
    ...outcome,
    others: [...outcome.others, ...others],
  });

/**
 * A write to another task of the step's own workflow, with a note saying what was done. What follows adds to it:
 * `pipe(Workflow.writeTo({ taskId, note }), Workflow.inWorkflow("review"), Workflow.requeuedBy("again"))`.
 */
export const writeTo = (input: { readonly taskId: string; readonly note: string }): OtherTaskWrite => ({
  taskId: input.taskId,
  note: input.note,
  maybeWorkflow: Option.none(),
  maybeFields: Option.none(),
  files: [],
  maybeRequeue: Option.none(),
});

/** The task is one of this workflow. */
export const inWorkflow =
  (workflow: string) =>
  (write: OtherTaskWrite): OtherTaskWrite => ({ ...write, maybeWorkflow: Option.some(workflow) });

/** Lays fields over the task's own, encoded as its workflow's task schema stores them. */
export const settingFields =
  (fields: Readonly<Record<string, unknown>>) =>
  (write: OtherTaskWrite): OtherTaskWrite => ({ ...write, maybeFields: Option.some(fields) });

/** Adds files to the task's own. */
export const addingFiles =
  (files: ReadonlyArray<NewFile>) =>
  (write: OtherTaskWrite): OtherTaskWrite => ({ ...write, files: [...write.files, ...files] });

/** Sends the task back through this task or request event of its workflow once written, as a requeue does. */
export const requeuedBy =
  (event: string) =>
  (write: OtherTaskWrite): OtherTaskWrite => ({ ...write, maybeRequeue: Option.some({ event }) });
