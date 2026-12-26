import { Option } from "effect";

/** Pools, workers and filesystems share the same naming rules as `jive-resource-provider-compute`. */
const COMPUTE_SEGMENT = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export interface ParsedComputeFilesystemId {
  readonly pool: string;
  readonly name: string;
}

/** Parses a compute filesystem `<pool>/<name>` id, or returns none when either segment violates compute naming rules. */
export const parseComputeFilesystemId = (instance: string): Option.Option<ParsedComputeFilesystemId> => {
  const parts = instance.split("/");
  if (parts.length !== 2) return Option.none();
  const maybePool = Option.filter(Option.fromUndefinedOr(parts[0]), (segment) => COMPUTE_SEGMENT.test(segment));
  const maybeName = Option.filter(Option.fromUndefinedOr(parts[1]), (segment) => COMPUTE_SEGMENT.test(segment));
  return Option.all({ pool: maybePool, name: maybeName });
};

/** A worker binding names its creation pool. A filesystem binding names the `<pool>/<name>` share itself. */
export const validComputeInstance = (type: string, instance: string): boolean => {
  if (type === "worker") return COMPUTE_SEGMENT.test(instance);
  if (type === "filesystem") return Option.isSome(parseComputeFilesystemId(instance));
  return false;
};

/** DigitalOcean identifies each physical share by UUID, including after name reuse. */
export const validDigitalOceanShareId = (value: string): boolean => value.length === 36 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
