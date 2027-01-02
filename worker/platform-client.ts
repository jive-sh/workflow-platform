import type { ConvexHttpClient } from "convex/browser";
import { type FunctionReference, getFunctionName } from "convex/server";
import type { Infer } from "convex/values";
import { Context, Data, Effect, Option, Schema } from "effect";
import { AffinityBranchSchema } from "../src/affinity-branch";
import { ResourceCallRefused } from "../src/definition/resources";
import type { FoundTask, KeyClaim } from "../src/definition/tasks";
import type { StepMeasurements } from "../src/graph";
import type { Immutable } from "../src/immutable";
import { optionalField } from "../src/optional-field";
import { PLATFORM_VERSION, STATED_PLATFORM_VERSION_KEY } from "../src/platform-version";
import { findResourceCallRefusal } from "../src/worker-access/refusals";
import type * as Wire from "./wire-validators";

export class PlatformCallFailed extends Data.TaggedError("PlatformCallFailed")<{ readonly call: string; readonly cause: unknown }> {
  override get message() {
    return `${this.call} failed: ${String(this.cause)}`;
  }
}

const TaskNote = Schema.Struct({
  workflow: Schema.String,
  step: Schema.optionalKey(Schema.String),
  note: Schema.String,
  at: Schema.Number,
  by: Schema.optionalKey(Schema.Struct({ workflow: Schema.String, step: Schema.String, task: Schema.String })),
});
const File = Schema.Struct({ name: Schema.String, ref: Schema.String });

/** A taken step, from the JSON of the workforce's `take`. */
export const TakenStep = Schema.Struct({
  run: Schema.String,
  workflow: Schema.String,
  step: Schema.String,
  task: Schema.Struct({ id: Schema.String, fields: Schema.Unknown, files: Schema.Array(File), notes: Schema.Array(TaskNote) }),
  maybeLastFingerprint: Schema.OptionFromOptionalKey(Schema.String),
  maybeModelResource: Schema.OptionFromOptionalKey(Schema.String),
  maybeModelChoice: Schema.OptionFromOptionalKey(Schema.Struct({ resource: Schema.String, model: Schema.String, connector: Schema.String })),
  maybeAffinityBranch: Schema.OptionFromOptionalKey(AffinityBranchSchema),
  maybeResources: Schema.OptionFromOptionalKey(
    Schema.Record(Schema.String, Schema.Struct({ connection: Schema.String, provider: Schema.String, type: Schema.String, instance: Schema.String })),
  ),
}).pipe(
  Schema.encodeKeys({
    maybeLastFingerprint: "lastFingerprint",
    maybeModelResource: "modelResource",
    maybeModelChoice: "modelChoice",
    maybeAffinityBranch: "affinityBranch",
    maybeResources: "resources",
  }),
);
export type TakenStep = typeof TakenStep.Type;
const decodeTaken = Schema.decodeUnknownEffect(Schema.OptionFromNullOr(TakenStep));

/** Where a task is now (`TaskPlace`). */
const TaskPlace = Schema.Union([
  Schema.Struct({ line: Schema.String }),
  Schema.Struct({ step: Schema.String }),
  Schema.Struct({ end: Schema.String }),
  Schema.Struct({ manual: Schema.String }),
]);
const Found = Schema.Array(
  Schema.Struct({
    taskId: Schema.String,
    workflow: Schema.String,
    fields: Schema.Unknown,
    files: Schema.Array(File),
    notes: Schema.Array(TaskNote),
    at: TaskPlace,
  }),
);
const decodeFound = Schema.decodeUnknownEffect(Found);

const Claimed = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("held") }),
  Schema.Struct({ kind: Schema.Literal("heldByOther"), taskId: Schema.String, at: TaskPlace }),
]);
const decodeClaimed = Schema.decodeUnknownEffect(Claimed);
/** Why a claim fails on a server that has no `claimKey`. */
const CLAIM_NOT_OFFERED = "the organization's server offers no claim of a key";

/** That the task of a run was withdrawn while its step ran (`tasks.withdraw`), and the end state it went to instead. */
export interface TaskWithdrawal {
  readonly endState: string;
}

/**
 * What `complete` and `heartbeat` answer (`runAnswerValidator`): null while the run's result counts, as every version
 * before 6.4.0 answers, or the end state its task was withdrawn to.
 */
const RunAnswer = Schema.OptionFromNullOr(Schema.Struct({ withdrawn: Schema.Struct({ endState: Schema.String }) }));
/** The withdrawal an answer of `complete` or `heartbeat` names, if it names one. A heartbeat thread decodes it too. */
export const decodeRunAnswerSync = (answer: unknown): Option.Option<TaskWithdrawal> =>
  Option.map(Schema.decodeUnknownSync(RunAnswer)(answer), ({ withdrawn }) => withdrawn);
const withdrawalOf = (call: "complete" | "heartbeat", answer: unknown) =>
  Effect.mapError(
    Effect.map(
      Schema.decodeUnknownEffect(RunAnswer)(answer),
      Option.map(({ withdrawn }): TaskWithdrawal => withdrawn),
    ),
    (cause) => new PlatformCallFailed({ call, cause }),
  );

/** A write to another task as a worker reports it: its files already kept in the organization's file store. */
export type ReportedOtherWrite = Immutable<Infer<typeof Wire.reportedOtherWrite>>;

export interface CompleteInput extends Immutable<Infer<typeof Wire.completion>> {
  readonly measurements: StepMeasurements;
}

export interface FailInput extends Immutable<Infer<typeof Wire.failure>> {
  readonly measurements: StepMeasurements;
}

const WorkflowBudgets = Schema.Array(
  Schema.Struct({ workflow: Schema.String, budgets: Schema.NullOr(Schema.Struct({ agents: Schema.Number, cpu: Schema.Number })) }),
);
/** Each workflow's budget limits as registered, or null for one not registered. */
export type WorkflowBudgets = typeof WorkflowBudgets.Type;
const decodeBudgets = Schema.decodeUnknownEffect(WorkflowBudgets);

export type WorkerModelOffer = Immutable<Infer<typeof Wire.modelOffer>>;
export type TakeInput = Immutable<Infer<typeof Wire.taking>>;
export type FindTasksInput = Immutable<Infer<typeof Wire.findingTasks>>;
export type ClaimKeyInput = Immutable<Infer<typeof Wire.claimingKey>>;

/**
 * A take with the platform version `version` stated among its `packageVersions` (`STATED_PLATFORM_VERSION_KEY`), so a
 * server from 8.4.0 knows which runs the worker can take, and one before it never sees the key. A run's refresh
 * (`reportOnly`) states none: a server before 8.4.0 keeps no report from one whose `packageVersions` names more than
 * its one workflow. Pure.
 */
export const statingPlatformVersion = (input: TakeInput, version: string): TakeInput =>
  Option.isSome(Option.fromUndefinedOr(input.reportOnly))
    ? input
    : {
        ...input,
        packageVersions: { ...Option.getOrElse(Option.fromUndefinedOr(input.packageVersions), () => ({})), [STATED_PLATFORM_VERSION_KEY]: version },
      };

/** What a worker asks of the workflow platform in Convex: take a task, report on it, and read other tasks for its run. */
export interface IWorkflowPlatformClient<Completion extends Option.Option<TaskWithdrawal> | void = Option.Option<TaskWithdrawal>> {
  /**
   * Each workflow's budget limits, so a worker asks `takeNext` only for steps a budget can admit. Every component call in
   * a take costs tens of milliseconds, and a take makes one per workflow it is given, so asking for all 30 of a
   * workforce's workflows held each take near a second while nothing could run (2026-11-29). The workforce's `budgets`
   * query reads only each workflow's registration summary, never its graph. None when the workforce has no `budgets`
   * function: the worker then asks for every step.
   */
  budgets(): Effect.fn.Return<Option.Option<WorkflowBudgets>, PlatformCallFailed>;
  /** The next task for one of the steps a worker offers; none when nothing waits that it may take. */
  takeNext(input: TakeInput): Effect.fn.Return<Option.Option<TakenStep>, PlatformCallFailed>;
  /**
   * Reports a step's end state. Answers the withdrawal of its task when the task was withdrawn while the step ran: what
   * it reported is kept on the task, but the task goes to the withdrawal's end state, not on.
   */
  complete(input: CompleteInput): Effect.fn.Return<Completion, PlatformCallFailed>;
  /** Reports a failed run; `outside`, sent only when an outside service failed it, makes it no try. */
  fail(input: FailInput): Effect.fn.Return<void, PlatformCallFailed>;
  /** Extends a run's lease. Answers the withdrawal of its task when the task was withdrawn while the step runs, so the step is stopped. */
  heartbeat(input: {
    readonly workflow: string;
    readonly run: string;
    readonly leaseMs: number;
  }): Effect.fn.Return<Option.Option<TaskWithdrawal>, PlatformCallFailed>;
  /**
   * Where a thread of its own can send this client's heartbeats (`heartbeat-thread.ts`): the deployment's URL and the
   * heartbeat function's name. A step can hold the worker's thread for minutes, and a heartbeat behind it lost a working
   * run's lease (2026-11-29). None for a client with no deployment behind it (a test's fake): its heartbeats run inline.
   */
  heartbeatTarget(): Option.Option<HeartbeatTarget>;
  /** Tasks of `in` that the run `run` of `workflow` asks for; Convex refuses a workflow its step may not read. */
  findTasks(input: FindTasksInput): Effect.fn.Return<ReadonlyArray<FoundTask>, PlatformCallFailed>;
  /**
   * Claims a key for the task of the run `run` of `workflow` (`Tasks.claimKey`). It fails when the organization's server
   * has no such function, or Convex refuses the claim, such as for a step whose access doesn't list its own workflow to write.
   */
  claimKey(input: ClaimKeyInput): Effect.fn.Return<KeyClaim, PlatformCallFailed>;
  /**
   * The organization's comment functions, called as a run (`WorkflowComments`); none when its server has none, and a
   * worker then refuses to start for a step that uses them.
   */
  commentCalls(): Option.Option<ICommentCalls>;
  /**
   * The organization's resource call, made as a run (`Resources`); none when its server has none, and a worker then
   * refuses to start for a step that uses it.
   */
  resourceCalls(): Option.Option<IResourceCalls>;
}

/**
 * The organization's resource call, as a run makes it: one resource function of the connector its resource is bound to.
 * It fails with `ResourceCallRefused` when the organization's server refuses the call, and with `PlatformCallFailed` when
 * the call got no answer.
 */
export interface IResourceCalls {
  call(input: {
    readonly run: string;
    readonly resource: string;
    readonly module: string;
    readonly function: string;
    readonly args: Readonly<Record<string, unknown>>;
  }): Effect.fn.Return<unknown, PlatformCallFailed | ResourceCallRefused>;
}

/** The organization's comment functions, as a run calls them; answers are decoded by the run's `WorkflowComments`. */
export interface ICommentCalls {
  get(input: { readonly run: string; readonly comment: string }): Effect.fn.Return<unknown, PlatformCallFailed>;
  react(input: {
    readonly run: string;
    readonly comment: string;
    readonly agent: string;
    readonly emoji: string;
    readonly on: boolean;
  }): Effect.fn.Return<void, PlatformCallFailed>;
  reply(input: {
    readonly run: string;
    readonly conversation: string;
    readonly agent: string;
    readonly text: string;
    readonly key: string;
  }): Effect.fn.Return<unknown, PlatformCallFailed>;
  edit(input: { readonly run: string; readonly comment: string; readonly text: string }): Effect.fn.Return<void, PlatformCallFailed>;
}

/**
 * Where a heartbeat thread sends a run's heartbeats; `adminKey` where the workforce's functions are internal, `sessionToken`
 * where a worker calls the organization's worker functions with its own token.
 */
export type HeartbeatTarget = Immutable<Infer<typeof Wire.heartbeatTarget>>;

/** Before 6.4.0, managed workers recorded a successful report without returning the answer from super.complete. */
type WorkerClient = IWorkflowPlatformClient<Option.Option<TaskWithdrawal> | void>;

export class WorkflowPlatformClient extends Context.Service<WorkflowPlatformClient, WorkerClient>()("WorkflowPlatformClient") {}

/** Keep the decoded withdrawal local to one attempt, even when an override discards the return value. */
class CompletionAnswer extends Context.Service<CompletionAnswer, { maybeWithdrawal: Option.Option<TaskWithdrawal> }>()("WorkflowPlatform/CompletionAnswer") {}

export const completeRun = function* (input: {
  readonly client: WorkerClient;
  readonly report: CompleteInput;
}): Effect.fn.Return<Option.Option<TaskWithdrawal>, PlatformCallFailed> {
  const answer = { maybeWithdrawal: Option.none<TaskWithdrawal>() };
  const returned = yield* Effect.provideService(
    Effect.gen(() => input.client.complete(input.report)),
    CompletionAnswer,
    answer,
  );
  return Option.isOption(returned) ? returned : answer.maybeWithdrawal;
};

/** The organization's comment functions, as a run's worker calls them. */
export interface CommentFunctions {
  readonly get: FunctionReference<"query">;
  readonly react: FunctionReference<"mutation">;
  readonly reply: FunctionReference<"mutation">;
  readonly edit: FunctionReference<"mutation">;
}

/** The workforce functions `workforceFunctions` defines, as the workforce app's generated `api` names them, after `...WORKER_FUNCTION_DEFAULTS`. */
export interface WorkerFunctions {
  readonly take: FunctionReference<"mutation">;
  readonly complete: FunctionReference<"mutation">;
  readonly fail: FunctionReference<"mutation">;
  readonly heartbeat: FunctionReference<"mutation">;
  readonly findTasks: FunctionReference<"query">;
  /** Each workflow's budget limits (`IWorkflowPlatformClient.budgets`); a workforce without it is asked for every step. */
  readonly maybeBudgets: Option.Option<FunctionReference<"query">>;
  /** The organization's comment functions (`IWorkflowPlatformClient.commentCalls`); with none, no step may use `WorkflowComments`. */
  readonly maybeComments: Option.Option<CommentFunctions>;
  /** The organization's resource call (`IWorkflowPlatformClient.resourceCalls`); with none, no step may use `Resources`. */
  readonly maybeResourceCall: Option.Option<FunctionReference<"action">>;
  /** The organization's claim of a key (`IWorkflowPlatformClient.claimKey`); with none, every claim fails saying so. */
  readonly maybeClaimKey: Option.Option<FunctionReference<"mutation">>;
}

/** A workforce that has only the functions every one has. */
export const WORKER_FUNCTION_DEFAULTS = {
  maybeBudgets: Option.none(),
  maybeComments: Option.none(),
  maybeResourceCall: Option.none(),
  maybeClaimKey: Option.none(),
} as const;

class ConvexClient implements IWorkflowPlatformClient {
  constructor(
    private readonly client: ConvexHttpClient,
    private readonly functions: WorkerFunctions,
    /** Threaded heartbeats use the same credentials as the calling worker. */
    private readonly options: Immutable<Infer<typeof Wire.credentials>> = {},
  ) {}

  private get session() {
    return optionalField("sessionToken", Option.fromUndefinedOr(this.options.sessionToken));
  }

  private call(name: "take" | "complete" | "fail" | "heartbeat", args: Record<string, unknown>) {
    return Effect.tryPromise({
      try: (): Promise<unknown> => this.client.mutation(this.functions[name], { ...args, ...this.session }),
      catch: (cause) => new PlatformCallFailed({ call: name, cause }),
    });
  }

  *budgets() {
    const { maybeBudgets } = this.functions;
    if (Option.isNone(maybeBudgets)) return Option.none<WorkflowBudgets>();
    const read = yield* Effect.tryPromise({
      try: (): Promise<unknown> => this.client.query(maybeBudgets.value, this.session),
      catch: (cause) => new PlatformCallFailed({ call: "budgets", cause }),
    });
    return Option.some(yield* Effect.mapError(decodeBudgets(read), (cause) => new PlatformCallFailed({ call: "budgets", cause })));
  }

  *takeNext(input: TakeInput) {
    // Only a signed-in machine's take goes to `workers:take`, which reads `packageVersions`. The internal take an admin key calls has none.
    const isSignedIn = Option.isSome(Option.fromUndefinedOr(this.options.sessionToken));
    const sent = isSignedIn ? statingPlatformVersion(input, PLATFORM_VERSION) : input;
    const taken = yield* this.call("take", { ...sent, steps: [...sent.steps] });
    return yield* Effect.mapError(decodeTaken(taken), (cause) => new PlatformCallFailed({ call: "take", cause }));
  }

  *complete(input: CompleteInput) {
    const maybeWithdrawal = yield* withdrawalOf("complete", yield* this.call("complete", { ...input }));
    if (Option.isSome(maybeWithdrawal)) {
      const maybeAnswer = yield* Effect.serviceOption(CompletionAnswer);
      if (Option.isSome(maybeAnswer)) maybeAnswer.value.maybeWithdrawal = maybeWithdrawal;
    }
    return maybeWithdrawal;
  }

  *fail(input: FailInput) {
    yield* this.call("fail", { ...input });
  }

  heartbeatTarget() {
    const target: HeartbeatTarget = {
      url: this.client.url,
      heartbeat: getFunctionName(this.functions.heartbeat),
      ...optionalField("adminKey", Option.fromUndefinedOr(this.options.adminKey)),
      ...this.session,
    };
    return Option.some(target);
  }

  *heartbeat(input: { readonly workflow: string; readonly run: string; readonly leaseMs: number }) {
    return yield* withdrawalOf("heartbeat", yield* this.call("heartbeat", input));
  }

  *findTasks(input: FindTasksInput) {
    const found = yield* Effect.tryPromise({
      try: (): Promise<unknown> => this.client.query(this.functions.findTasks, { ...input, ...this.session }),
      catch: (cause) => new PlatformCallFailed({ call: "findTasks", cause }),
    });
    return yield* Effect.mapError(decodeFound(found), (cause) => new PlatformCallFailed({ call: "findTasks", cause }));
  }

  *claimKey(input: ClaimKeyInput) {
    const { maybeClaimKey } = this.functions;
    if (Option.isNone(maybeClaimKey)) return yield* Effect.fail(new PlatformCallFailed({ call: "claimKey", cause: CLAIM_NOT_OFFERED }));
    const claimed = yield* Effect.tryPromise({
      try: (): Promise<unknown> => this.client.mutation(maybeClaimKey.value, { ...input, takeOverFrom: [...input.takeOverFrom], ...this.session }),
      catch: (cause) => new PlatformCallFailed({ call: "claimKey", cause }),
    });
    return yield* Effect.mapError(decodeClaimed(claimed), (cause) => new PlatformCallFailed({ call: "claimKey", cause }));
  }

  commentCalls(): Option.Option<ICommentCalls> {
    const client = this.client;
    const session = this.session;
    return Option.map(this.functions.maybeComments, (functions): ICommentCalls => {
      const query = (call: string, args: Record<string, unknown>) =>
        Effect.tryPromise({
          try: (): Promise<unknown> => client.query(functions.get, { ...args, ...session }),
          catch: (cause) => new PlatformCallFailed({ call, cause }),
        });
      const mutation = (call: "react" | "reply" | "edit", args: Record<string, unknown>) =>
        Effect.tryPromise({
          try: (): Promise<unknown> => client.mutation(functions[call], { ...args, ...session }),
          catch: (cause) => new PlatformCallFailed({ call: `comment ${call}`, cause }),
        });
      return {
        *get(input) {
          return yield* query("comment get", { ...input });
        },
        *react(input) {
          yield* mutation("react", { ...input });
        },
        *reply(input) {
          return yield* mutation("reply", { ...input });
        },
        *edit(input) {
          yield* mutation("edit", { ...input });
        },
      };
    });
  }

  resourceCalls(): Option.Option<IResourceCalls> {
    const client = this.client;
    const session = this.session;
    return Option.map(this.functions.maybeResourceCall, (resourceCall): IResourceCalls => ({
      *call(input) {
        const call = `${input.module}.${input.function}`;
        return yield* Effect.tryPromise({
          try: (): Promise<unknown> => client.action(resourceCall, { ...input, ...session, args: { ...input.args } }),
          catch: (cause) =>
            Option.match(findResourceCallRefusal(cause), {
              onNone: () => new PlatformCallFailed({ call: `resource call ${call}`, cause }),
              onSome: (refusal) => new ResourceCallRefused({ resource: input.resource, call, refusal }),
            }),
        });
      },
    }));
  }
}

type ClientArguments = ConstructorParameters<typeof ConvexClient>;
export type ConvexWorkflowPlatformClient = ConvexClient;

/** Direct construction infers the arguments and returns the current client. Subclasses can still override complete with a void result. */
export const ConvexWorkflowPlatformClient: {
  new <Args extends ClientArguments>(...args: Args): ConvexClient;
  new (...args: ClientArguments): WorkerClient;
} = ConvexClient;
