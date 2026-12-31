import { compareValues } from "convex/values";
import { Option } from "effect";
import { PLATFORM_VERSION } from "../platform-version";
import type { FingerprintedMachine } from "./bindings";
import type { Launch } from "./tables";

/**
 * Whether a machine is still the one its step would be given now, by its receipt, its fingerprint and the platform version
 * it was started with: a machine of another platform version than this server runs is not, so an upgrade drains it.
 */
export const isAssigned = (row: Launch, mount: string, maybeCurrent: Option.Option<FingerprintedMachine>): boolean => {
  const maybeReceipt = Option.fromUndefinedOr(row.receipt);
  const maybeAssignment = Option.fromUndefinedOr(row.assignment);
  return Option.exists(
    maybeCurrent,
    ({ pool, identity, connection, resource, module, machine }) =>
      row.connection === connection &&
      Option.contains(Option.fromNullOr(row.resource), resource) &&
      row.worker.startsWith(`${pool}/`) &&
      Option.exists(maybeReceipt, (receipt) => receipt.pool === pool) &&
      Option.exists(
        maybeAssignment,
        (assignment) =>
          assignment.mount === mount &&
          assignment.module === module &&
          Option.contains(Option.fromUndefinedOr(assignment.identity), identity) &&
          Option.contains(Option.fromUndefinedOr(assignment.platformVersion), PLATFORM_VERSION) &&
          compareValues(assignment.machine, machine) === 0,
      ),
  );
};
