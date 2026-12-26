import { Data, type Option } from "effect";

/**
 * What a code or agent step fails with when a service outside it could not do its work: a usage or rate limit, an
 * overload, an outage. A run that fails with it says nothing about its task, so it is no try: it never counts toward
 * the step's `retries.limit`, and its task goes back to the place it held in its queue, not taken again before
 * `retryAt`, or before a wait that doubles with each such failure in a row when the service named no time. Any other
 * failure is a try.
 */
export class OutsideServiceUnavailable extends Data.TaggedError("OutsideServiceUnavailable")<{
  /** The service, by its own name: `claude`, `jev`. */
  readonly service: string;
  /** Its own words on why, such as "You've hit your weekly limit · resets 6am (UTC)". */
  readonly reason: string;
  /** When the service said it can do the work again, in unix milliseconds. */
  readonly retryAt: Option.Option<number>;
}> {
  override get message() {
    return `${this.service} could not do the work: ${this.reason}`;
  }
}
