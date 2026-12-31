import { Context, Data, type Effect } from "effect";

/**
 * A resource call that got no answer: the organization couldn't be reached, or its server or the connector failed (a 5xx,
 * a rate limit, an unexpected error). The same call may be answered when it is made again.
 */
export class ResourceCallFailed extends Data.TaggedError("ResourceCallFailed")<{ readonly resource: string; readonly call: string; readonly cause: unknown }> {
  override get message() {
    return `the call ${this.call} on resource ${this.resource} failed: ${String(this.cause)}`;
  }
}

/**
 * A resource call refused for what it asks, before any connector is reached: by the worker, for a call outside what the
 * run may reach (`OutsideStepAccess`), or by the organization's server (`WorkerRequestTooLarge` for arguments over its
 * cap, `RunNotYours`, `WorkerRefused`). The same call is refused again, so it is no outside failure. `refusal` is the
 * refuser's own tag and words.
 */
export class ResourceCallRefused extends Data.TaggedError("ResourceCallRefused")<{
  readonly resource: string;
  readonly call: string;
  readonly refusal: { readonly tag: string; readonly message: string };
}> {
  override get message() {
    return `the call ${this.call} on resource ${this.resource} was refused (${this.refusal.tag}): ${this.refusal.message}`;
  }
}

/**
 * The API of the connectors behind a step's declared resources. A step names one of the resources its access lists, a
 * resource function of the provider that resource is (`module` and `function`, such as `repositories.get`), and that
 * function's own arguments; the call goes to the connector the organization bound the resource to, as the step's
 * workflow, and the connector checks the grant the binding made before it opens its credential. The credential never
 * reaches the step. The answer is the connector's own, as its provider declares it (a `{ status: "refused", reason }`
 * included), for the provider's typed client to read. A call the worker or the organization's server refuses fails with
 * `ResourceCallRefused`, and one that got no answer with `ResourceCallFailed`.
 */
export interface IResources {
  call(input: {
    readonly resource: string;
    readonly module: string;
    readonly function: string;
    /** The function's own arguments; never the connection or the caller, which the organization's server names. */
    readonly args: Readonly<Record<string, unknown>>;
  }): Effect.fn.Return<unknown, ResourceCallFailed | ResourceCallRefused>;
}

export class Resources extends Context.Service<Resources, IResources>()("Resources") {}
