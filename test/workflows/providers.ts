import { Array as Arr, Option, Predicate } from "effect";
import { isSafeBoundId, type BoundCallProviders, type BoundIdFormat, type BoundParsedId, type BoundProviderDefinition } from "../../src";

/** Resource providers as an organization's connectors define them, for the bound calls a run may make on them. */
const segmented = (parts: ReadonlyArray<{ readonly name: string; readonly allowed: RegExp }>, ignoresCase: boolean): BoundIdFormat => ({
  parseId: (text) => {
    const pieces = text.split("/");
    if (pieces.length !== parts.length) return Option.none();
    const entries: Array<readonly [string, string]> = [];
    for (const [index, part] of parts.entries()) {
      const value = Option.getOrElse(Arr.get(pieces, index), () => "");
      if (!part.allowed.test(value)) return Option.none();
      entries.push([part.name, value]);
    }
    const record = Object.fromEntries(entries);
    const id = ignoresCase ? text.toLowerCase() : text;
    const reach = Option.getOrElse(Arr.get(pieces, 0), () => "").toLowerCase();
    const parsed: BoundParsedId = { id, reach, parts: record };
    return isSafeBoundId(parsed) ? Option.some(parsed) : Option.none();
  },
});

const repoId = segmented(
  [
    { name: "organization", allowed: /^[A-Za-z0-9-]+$/ },
    { name: "name", allowed: /^[A-Za-z0-9._-]+$/ },
  ],
  true,
);
const filesystemId = segmented(
  [
    { name: "pool", allowed: /^[a-z0-9-]+$/ },
    { name: "name", allowed: /^[a-z0-9-]+$/ },
  ],
  false,
);
const singleId = segmented([{ name: "id", allowed: /^[A-Za-z0-9._-]+$/ }], false);

/** What a connector answers of one resource, by its fields: a type whose resources answer an `immutableId` has one. */
const answering = (...fields: ReadonlyArray<string>) => ({ fields: Object.fromEntries(fields.map((field) => [field, "string"])) });

const readString = (record: Readonly<Record<string, unknown>>, key: string): Option.Option<string> =>
  Option.filter(Option.fromUndefinedOr(record[key]), Predicate.isString);

export const gitHost: BoundProviderDefinition = {
  kind: "git-host",
  resourceTypes: {
    repository: {
      module: "repositories",
      id: repoId,
      resource: answering("id", "immutableId", "name", "owner"),
      createdIn: {
        id: repoId,
        readId: (spec) =>
          Option.flatMap(Option.all({ organization: readString(spec, "organization"), name: readString(spec, "name") }), ({ organization, name }) =>
            repoId.parseId(`${organization}/${name}`),
          ),
      },
      idAfterChanges: (parsed, changes) => {
        const maybeName = readString(changes, "name");
        if (Option.isNone(maybeName)) return "unchanged";
        const organization = Option.getOrElse(Option.fromUndefinedOr(parsed.parts["organization"]), () => "");
        return repoId.parseId(`${organization}/${maybeName.value}`);
      },
      permissions: ["read", "write-source", "administer"],
      pinnedPermissions: ["write-source"],
      requires: { create: "administer", get: "read", update: "administer", remove: "administer" },
      operations: {
        compare: {
          args: { other: "string" },
          requires: "read",
          idArguments: [{ argument: "other", resourceType: "repository", permission: "read" }],
        },
      },
    },
  },
};

export const compute: BoundProviderDefinition = {
  kind: "compute",
  resourceTypes: {
    filesystem: {
      module: "filesystems",
      id: filesystemId,
      resource: answering("id", "pool", "name", "sizeGib", "region", "state"),
      createdIn: {
        id: filesystemId,
        readId: (spec) =>
          Option.flatMap(Option.all({ pool: readString(spec, "pool"), name: readString(spec, "name") }), ({ pool, name }) =>
            filesystemId.parseId(`${pool}/${name}`),
          ),
      },
      idAfterChanges: () => "unchanged",
      permissions: ["mount", "administer"],
      pinnedPermissions: ["mount"],
      requires: { create: "administer", get: "mount", update: "administer", remove: "administer" },
      operations: {},
    },
  },
};

export const classifier: BoundProviderDefinition = {
  kind: "classifier",
  resourceTypes: {
    classifier: {
      module: "classifiers",
      id: singleId,
      resource: answering("id"),
      createdIn: { id: singleId, readId: () => Option.none() },
      idAfterChanges: () => "unchanged",
      permissions: ["classify"],
      requires: { create: "classify", get: "classify", update: "classify", remove: "classify" },
      operations: {
        classify: { args: { state: "any", questions: "any" }, requires: "classify", idArguments: [] },
      },
    },
  },
};

export const objectStore: BoundProviderDefinition = {
  kind: "object-store",
  resourceTypes: {
    bucket: {
      module: "buckets",
      id: singleId,
      resource: answering("id"),
      createdIn: { id: singleId, readId: () => Option.none() },
      idAfterChanges: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", update: "write", remove: "write" },
      operations: {},
    },
  },
};

export const skillFiles: BoundProviderDefinition = {
  kind: "skill-files",
  resourceTypes: {
    library: {
      module: "libraries",
      id: singleId,
      resource: answering("id"),
      createdIn: { id: singleId, readId: () => Option.none() },
      idAfterChanges: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", update: "write", remove: "write" },
      operations: {},
    },
  },
};

/** Every provider above, with those whose operations take data only. */
export const PROVIDERS: BoundCallProviders = {
  providers: [classifier, compute, gitHost, objectStore, skillFiles],
  dataOnlyProviders: ["classifier", "object-store", "skill-files"],
};
