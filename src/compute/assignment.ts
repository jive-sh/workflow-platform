import { compareValues } from "convex/values";
import { Option } from "effect";
import type { FingerprintedMachine } from "./bindings";
import type { Launch } from "./tables";

/** Whether a machine is still the one its step would be given now, by its receipt and its fingerprint. */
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
          compareValues(assignment.machine, machine) === 0,
      ),
  );
};
