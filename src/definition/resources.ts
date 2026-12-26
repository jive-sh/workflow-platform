import { Context, Data, type Effect } from "effect";

export class ResourceCallFailed extends Data.TaggedError("ResourceCallFailed")<{ readonly resource: string; readonly call: string; readonly cause: unknown }> {
  override get message() {
    return `the call ${this.call} on resource ${this.resource} failed: ${String(this.cause)}`;
  }
}

/**
 * The API of the connectors behind a step's declared resources. A step names one of the resources its access lists, a
 * resource function of the provider that resource is (`module` and `function`, such as `repositories.get`), and that
 * function's own arguments; the call goes to the connector the organization bound the resource to, as the step's
 * workflow, and the connector checks the grant the binding made before it opens its credential. The credential never
 * reaches the step. The answer is the connector's own, as its provider declares it (a `{ status: "refused", reason }`
 * included), for the provider's typed client to read.
 */
export interface IResources {
  call(input: {
    readonly resource: string;
    readonly module: string;
    readonly function: string;
    /** The function's own arguments; never the connection or the caller, which the organization's server names. */
    readonly args: Readonly<Record<string, unknown>>;
  }): Effect.fn.Return<unknown, ResourceCallFailed>;
}

export class Resources extends Context.Service<Resources, IResources>()("Resources") {}
