import { Context, Data, type Effect, type Option } from "effect";

/** The build could not run at all, such as when the toolchain is missing. A build that runs and fails is a result. */
export class ProgramBuildFailed extends Data.TaggedError("ProgramBuildFailed")<{ readonly cause: unknown }> {
  override get message() {
    return `the program build failed: ${String(this.cause)}`;
  }
}

/** What one build of the program produced. */
export interface ProgramBuildResult {
  /** Whether the compiled functions linked into one runnable program. */
  readonly linked: boolean;
  /** Functions in the program, compiled by this build, still failing to compile, and left out because they refused the link. */
  readonly functions: { readonly total: number; readonly compiled: number; readonly failing: number; readonly excluded: number };
  /** Why it didn't link, when it didn't. */
  readonly failure: Option.Option<string>;
}

/** Whether one function's unit compiles now, and the compiler's first error when it doesn't. */
export interface UnitCompiled {
  readonly compiles: boolean;
  readonly error: Option.Option<string>;
}

/**
 * The interface a workflow's build step uses to build the program it works on: compile what changed, link it, and
 * publish the result where the organization serves it. The organization provides the implementation (which toolchain,
 * which machine, where the program and its output live). `changedFunctions` names what the step knows changed; an
 * implementation may find more by itself. The worker records `functions.compiled` as the step's compiles.
 */
export interface IProgramBuild {
  build(input: { readonly changedFunctions: ReadonlyArray<string> }): Effect.fn.Return<ProgramBuildResult, ProgramBuildFailed>;
  /**
   * Compiles the unit of the function at `address` from its source now, alone, against the program's headers, so a step
   * learns whether that one function compiles without a whole build. The worker records it as one compile.
   */
  compileUnit(input: { readonly address: number }): Effect.fn.Return<UnitCompiled, ProgramBuildFailed>;
}

export class ProgramBuild extends Context.Service<ProgramBuild, IProgramBuild>()("ProgramBuild") {}
