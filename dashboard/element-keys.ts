/**
 * `step:<step id>`, `decision:<step id>` (the question where a step's routes split), `end:<end state>`,
 * `event:<event id>` or `line:<graph line id>`. Elements are compared and commented on by these keys.
 */
export type ElementKey = `step:${string}` | `decision:${string}` | `end:${string}` | `event:${string}` | `line:${string}`
