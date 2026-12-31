import { Array as Arr, Option, Predicate, Record } from "effect";
import type { BoundResource, ResourceDeclaration } from "../graph";
import { permissionsOf } from "./declarations";

type Arguments = Readonly<Record<string, unknown>>;

/** A parsed resource identifier: its canonical spelling, reach segment, and individual segments. */
export interface BoundParsedId {
  readonly id: string;
  readonly reach: string;
  readonly parts: Readonly<Record<string, string>>;
}

/** Structural format contract compatible with `jive-abstract-connector`'s `IdFormat`. */
export interface BoundIdFormat {
  parseId(text: string): Option.Option<BoundParsedId>;
}

/** Structural custom-operation id-argument descriptor compatible with `jive-abstract-connector`'s `OperationDefinition`. */
export interface BoundOperationIdArgument {
  readonly argument: string;
  readonly resourceType: string;
  readonly permission: string;
}

/** Structural custom-operation descriptor compatible with `jive-abstract-connector`'s `OperationDefinition`. */
export interface BoundOperationDefinition {
  readonly args: Readonly<Record<string, unknown>>;
  readonly requires: string;
  readonly idArguments: ReadonlyArray<BoundOperationIdArgument>;
}

/** What every resource type descriptor has, of `jive-abstract-resource-provider`'s `ResourceTypeDefinition`. */
interface BoundResourceTypeFields {
  readonly module: string;
  readonly id: BoundIdFormat;
  /** The validator of what the type's connector answers for one resource; one with an `immutableId` field names a type that has one. */
  readonly resource: { readonly fields: Readonly<Record<string, unknown>> };
  readonly createdIn: {
    readonly id: BoundIdFormat;
    readId(spec: Arguments): Option.Option<BoundParsedId>;
  };
  idAfterChanges(parsed: BoundParsedId, changes: Arguments): Option.Option<BoundParsedId> | "unchanged";
  readonly permissions: ReadonlyArray<string>;
  readonly requires: {
    readonly create: string;
    readonly get: string;
    readonly update: string;
    readonly remove: string;
  };
  readonly operations: Readonly<Record<string, BoundOperationDefinition>>;
}

/**
 * Structural resource type descriptor compatible with `jive-abstract-resource-provider`'s `ResourceTypeDefinition`. One
 * defined with 0.11.0 or later also names the permissions a binding pins to the resource's immutable id; one defined
 * earlier names none, and pins none.
 */
export type BoundResourceTypeDefinition = BoundResourceTypeFields | (BoundResourceTypeFields & { readonly pinnedPermissions: ReadonlyArray<string> });

/** Structural provider descriptor compatible with `jive-abstract-connector`'s `ProviderDefinition`. */
export interface BoundProviderDefinition {
  readonly kind: string;
  readonly resourceTypes: Readonly<Record<string, BoundResourceTypeDefinition>>;
}

/** Provider registry passed into `boundCallResolver`, `findBoundArguments`, and `canonicalBindingId`. */
export interface BoundCallProviders {
  readonly providers: ReadonlyArray<BoundProviderDefinition>;
  /** Providers whose operations take data only: a bucket key, classifier model or library path never sends `id`. */
  readonly dataOnlyProviders: ReadonlyArray<string>;
}

/**
 * What a run asks of a resource it is bound to. `binding.immutableId` is the id the call reaches the resource by at its
 * connector: the binding names the resource by its instance, and the connector is given its immutable id instead.
 */
export interface BoundCall {
  readonly binding: BoundResource;
  readonly permissions: ReadonlyArray<string>;
  readonly module: string;
  readonly operation: string;
  readonly args: Arguments;
  /** The instance of the model the run took, for a call to generate, and which model that is where its step names it. */
  readonly maybeModelInstance: Option.Option<string>;
  readonly maybeModel: Option.Option<string>;
}

/**
 * Printable ASCII only, no URL/glob/escape characters (`\`, `%`, `*`, `?`, `#`), and no empty or traversal segments
 * (`.`, `..`). Mirrors `jive-abstract-connector`'s `isSafeId`.
 */
export const isSafeBoundId = ({ id, reach, parts }: BoundParsedId): boolean => {
  const safeText = (text: string): boolean => /^[\x21-\x7e]+$/.test(text) && !/[\\%*?#]/.test(text);
  const safeSegments = (text: string): boolean => text.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
  return (
    safeText(id) && safeSegments(id) && safeText(reach) && safeSegments(reach) && Object.values(parts).every((part) => safeText(part) && !part.includes("/"))
  );
};

const typesOf = (providers: ReadonlyArray<BoundProviderDefinition>, provider: string): Readonly<Record<string, BoundResourceTypeDefinition>> =>
  Option.getOrElse(
    Option.map(
      Arr.findFirst(providers, ({ kind }) => kind === provider),
      ({ resourceTypes }) => resourceTypes,
    ),
    () => ({}),
  );

/** Git host names are case insensitive. Preserve the stored spelling on legacy rows until their next bind. */
export const canonicalBindingId = (
  declared: { readonly provider: string; readonly type: string },
  instance: string,
  providers: ReadonlyArray<BoundProviderDefinition>,
): string => {
  if (declared.provider !== "git-host") return instance;
  const maybeId = Option.flatMap(Record.get(typesOf(providers, declared.provider), declared.type), (type) => type.id.parseId(instance));
  return Option.match(maybeId, { onNone: () => instance, onSome: ({ id }) => id });
};

/**
 * The permissions a declaration names that its provider pins to the resource's immutable id: a binding of one may store an
 * immutable id even where its type answers none, as a filesystem's share. None for a type its provider pins none of, or
 * of a provider the registry doesn't have.
 */
export const pinnedPermissionsOf = (declared: ResourceDeclaration, providers: ReadonlyArray<BoundProviderDefinition>): ReadonlyArray<string> =>
  Option.match(Record.get(typesOf(providers, declared.provider), declared.type), {
    onNone: () => [],
    onSome: (type) => ("pinnedPermissions" in type ? type.pinnedPermissions : []).filter((permission) => permissionsOf(declared).includes(permission)),
  });

/**
 * Whether a declared resource's type has an immutable id, which its connector answers beside its name and every call
 * reaches it by: a binding of one that stores none is unbound until a deploy reads it. None of a type, or a provider,
 * the registry doesn't have.
 */
export const requiresImmutableId = (declared: Pick<ResourceDeclaration, "provider" | "type">, providers: ReadonlyArray<BoundProviderDefinition>): boolean =>
  Option.exists(Record.get(typesOf(providers, declared.provider), declared.type), ({ resource }) => Object.hasOwn(resource.fields, "immutableId"));

/**
 * The id a connector is called with for what a binding names: the immutable id the binding stores, or, where it stores
 * none, `named`, the instance as the binding's provider spells it.
 */
export const connectorIdOf = (binding: BoundResource, named: string): string => Option.getOrElse(Option.fromUndefinedOr(binding.immutableId), () => named);

/** The arguments of a call on a resource type's own instance, by the provider's mapping from operations to permissions. */
const findOwnArguments = ({ binding, permissions, operation, args }: BoundCall, type: BoundResourceTypeDefinition): Option.Option<Arguments> => {
  const maybeParsed = Option.filter(type.id.parseId(binding.instance), isSafeBoundId);
  if (Option.isNone(maybeParsed)) return Option.none();
  const parsed = maybeParsed.value;
  const { id } = parsed;
  const target = connectorIdOf(binding, id);
  const isBound = (named: { readonly id: string }): boolean => named.id === id;
  const isSameInstance = (value: unknown): boolean => Predicate.isString(value) && Option.exists(type.id.parseId(value), isBound);
  const permits = (permission: string): boolean => type.permissions.includes(permission) && permissions.includes(permission);
  if (Option.exists(Option.fromUndefinedOr(args["id"]), (named) => !isSameInstance(named))) return Option.none();

  if (operation === "create" || operation === "update" || operation === "remove" || operation === "get") {
    if (!permits(type.requires[operation]) || Record.has(type.operations, operation)) return Option.none();
    if (operation === "create") {
      const { spec } = args;
      return type.createdIn.id === type.id && Predicate.isObject(spec) && Option.exists(type.createdIn.readId(spec), isBound)
        ? Option.some({ spec })
        : Option.none();
    }
    if (operation === "update") {
      const { changes } = args;
      if (!Predicate.isObject(changes)) return Option.none();
      const after = type.idAfterChanges(parsed, changes);
      return after === "unchanged" || Option.exists(after, isBound) ? Option.some({ id: target, changes }) : Option.none();
    }
    return Object.keys(args).every((key) => key === "id") ? Option.some({ id: target }) : Option.none();
  }

  return Option.map(
    Option.filter(
      Record.get(type.operations, operation),
      (custom) =>
        permits(custom.requires) &&
        Object.keys(args).every((key) => key === "id" || Object.hasOwn(custom.args, key)) &&
        custom.idArguments.every((other) =>
          Option.getOrElse(
            Option.map(Record.get(args, other.argument), (value) => other.resourceType === binding.type && isSameInstance(value) && permits(other.permission)),
            () => true,
          ),
        ),
    ),
    // Every other id the call names is the bound instance, so the connector is given its immutable id for it too.
    (custom) => ({
      ...args,
      ...Object.fromEntries(custom.idArguments.filter((other) => Object.hasOwn(args, other.argument)).map((other) => [other.argument, target])),
      id: target,
    }),
  );
};

/**
 * The arguments a run's call goes to the connector with: its own, on the bound instance, by its immutable id where the
 * binding stores one, and nothing else. None for a call that reaches outside the binding. The provider owns the mapping
 * from operations to permissions, and the worker supplies only operation data.
 */
export const findBoundArguments = (call: BoundCall, registry: BoundCallProviders): Option.Option<Arguments> => {
  const { binding, permissions, module, operation, args, maybeModelInstance, maybeModel } = call;
  const { instance, provider, type } = binding;
  if (instance === "" || instance === "*" || Object.hasOwn(Object.prototype, operation)) return Option.none();
  if (Option.isSome(maybeModelInstance)) {
    if (Option.exists(maybeModel, (model) => args["model"] !== model || Object.hasOwn(args, "id"))) return Option.none();
    return provider === "agentic" &&
      type === "generative-inference" &&
      maybeModelInstance.value === instance &&
      module === "inference" &&
      operation === "generate" &&
      permissions.includes("generate")
      ? Option.some({ ...args, id: connectorIdOf(binding, instance) })
      : Option.none();
  }
  const isItsClassification = (model: string): boolean =>
    provider === "classifier" && type === "classifier" && instance === model && module === "classifiers" && operation === "classify";
  if (Option.exists(maybeModel, (model) => !isItsClassification(model))) return Option.none();
  if (registry.dataOnlyProviders.includes(provider) && Object.hasOwn(args, "id")) return Option.none();
  if (operation === "list") return Option.none(); // A list reaches every instance, and a binding names one.
  const types = typesOf(registry.providers, provider);
  const isOnlyTypeOfModule = Object.values(types).filter((one) => one.module === module).length === 1;
  return Option.flatMap(
    Option.filter(Record.get(types, type), (one) => one.module === module && isOnlyTypeOfModule),
    (one) => findOwnArguments(call, one),
  );
};

/** Binds a fixed provider registry into `{ canonicalBindingId, pinnedPermissionsOf, requiresImmutableId, findBoundArguments }` for an organization host. */
export const boundCallResolver = (registry: BoundCallProviders) => ({
  canonicalBindingId: (declared: { readonly provider: string; readonly type: string }, instance: string): string =>
    canonicalBindingId(declared, instance, registry.providers),
  pinnedPermissionsOf: (declared: ResourceDeclaration): ReadonlyArray<string> => pinnedPermissionsOf(declared, registry.providers),
  requiresImmutableId: (declared: Pick<ResourceDeclaration, "provider" | "type">): boolean => requiresImmutableId(declared, registry.providers),
  findBoundArguments: (call: BoundCall): Option.Option<Arguments> => findBoundArguments(call, registry),
});
