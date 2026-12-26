import { describe, expect, test } from "bun:test";
import { Array as Arr, Option, Predicate } from "effect";
import { boundCallResolver, isSafeBoundId, type BoundCall, type BoundIdFormat, type BoundParsedId, type BoundProviderDefinition } from "../../src";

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

const readString = (record: Readonly<Record<string, unknown>>, key: string): Option.Option<string> =>
  Option.filter(Option.fromUndefinedOr(record[key]), Predicate.isString);

const gitHost: BoundProviderDefinition = {
  kind: "git-host",
  resourceTypes: {
    repository: {
      module: "repositories",
      id: repoId,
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

const compute: BoundProviderDefinition = {
  kind: "compute",
  resourceTypes: {
    filesystem: {
      module: "filesystems",
      id: filesystemId,
      createdIn: {
        id: filesystemId,
        readId: (spec) =>
          Option.flatMap(Option.all({ pool: readString(spec, "pool"), name: readString(spec, "name") }), ({ pool, name }) =>
            filesystemId.parseId(`${pool}/${name}`),
          ),
      },
      idAfterChanges: () => "unchanged",
      permissions: ["mount", "administer"],
      requires: { create: "administer", get: "mount", update: "administer", remove: "administer" },
      operations: {},
    },
  },
};

const classifier: BoundProviderDefinition = {
  kind: "classifier",
  resourceTypes: {
    classifier: {
      module: "classifiers",
      id: singleId,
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

const objectStore: BoundProviderDefinition = {
  kind: "object-store",
  resourceTypes: {
    bucket: {
      module: "buckets",
      id: singleId,
      createdIn: { id: singleId, readId: () => Option.none() },
      idAfterChanges: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", update: "write", remove: "write" },
      operations: {},
    },
  },
};

const skillFiles: BoundProviderDefinition = {
  kind: "skill-files",
  resourceTypes: {
    library: {
      module: "libraries",
      id: singleId,
      createdIn: { id: singleId, readId: () => Option.none() },
      idAfterChanges: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", update: "write", remove: "write" },
      operations: {},
    },
  },
};

const { canonicalBindingId, findBoundArguments } = boundCallResolver({
  providers: [classifier, compute, gitHost, objectStore, skillFiles],
  dataOnlyProviders: ["classifier", "object-store", "skill-files"],
});

/** What a run's call reaches: only the instance its workflow is bound to, by the operations the workflow declared a permission for. */
const call =
  (provider: string, type: string, instance: string, permissions: ReadonlyArray<string>, module: string) =>
  (operation: string, args: Readonly<Record<string, unknown>> = {}, more: Taken = NONE): Option.Option<unknown> =>
    findBoundArguments({ binding: { provider, type, connection: "c:1", instance }, permissions, module, operation, args, ...more });
type Taken = Pick<BoundCall, "maybeModel" | "maybeModelInstance">;
const NONE: Taken = { maybeModel: Option.none(), maybeModelInstance: Option.none() };
const maybeRefused = Option.none();

describe("a call on a bound repository", () => {
  const repository = call("git-host", "repository", "acme/app", ["read", "write-source", "administer"], "repositories");

  test("is on that repository, named or not, in any case", () => {
    expect(repository("get")).toEqual(Option.some({ id: "acme/app" }));
    expect(repository("get", { id: "Acme/App" })).toEqual(Option.some({ id: "acme/app" }));
    expect(repository("update", { changes: { description: "New." } })).toEqual(Option.some({ id: "acme/app", changes: { description: "New." } }));
    expect(repository("compare", { other: "Acme/App" })).toEqual(Option.some({ other: "Acme/App", id: "acme/app" }));
  });

  test.each([
    { name: "names another", operation: "get", args: { id: "acme/other" } },
    { name: "names none that can be one", operation: "get", args: { id: 1 } },
    { name: "sends more than an id", operation: "get", args: { id: "acme/app", ref: "main" } },
    { name: "lists", operation: "list", args: {} },
    { name: "renames it", operation: "update", args: { changes: { name: "other" } } },
    { name: "changes nothing it says", operation: "update", args: {} },
    { name: "creates another", operation: "create", args: { spec: { organization: "acme", name: "other" } } },
    { name: "creates nothing it says", operation: "create", args: { spec: "acme/app" } },
    { name: "names another repository in a custom operation's id argument", operation: "compare", args: { other: "acme/other" } },
    { name: "is no operation of a repository", operation: "paint", args: {} },
    { name: "is a word of the language", operation: "constructor", args: {} },
  ])("is refused when it $name", ({ operation, args }) => {
    expect(repository(operation, args)).toEqual(maybeRefused);
  });

  test("is refused without the permission the operation needs", () => {
    const reader = call("git-host", "repository", "acme/app", ["read"], "repositories");
    expect(Option.isSome(reader("get"))).toBe(true);
    expect(reader("update", { changes: { description: "New." } })).toEqual(maybeRefused);
    expect(call("git-host", "repository", "acme/app", ["root"], "repositories")("get")).toEqual(maybeRefused);
  });

  test.each([{ instance: "*" }, { instance: "" }, { instance: "acme" }])(
    'is refused when it is bound to "$instance", which is no one repository',
    ({ instance }) => {
      expect(call("git-host", "repository", instance, ["read"], "repositories")("get")).toEqual(maybeRefused);
    },
  );

  test("is refused in another module, and of a provider or type nobody knows", () => {
    expect(call("git-host", "repository", "acme/app", ["read"], "organizations")("get")).toEqual(maybeRefused);
    expect(call("git-host", "wiki", "acme/app", ["read"], "wikis")("get")).toEqual(maybeRefused);
    expect(call("gone", "repository", "acme/app", ["read"], "repositories")("get")).toEqual(maybeRefused);
  });
});

test("a call creates the very filesystem it is bound to", () => {
  const filesystem = call("compute", "filesystem", "pool/data", ["administer"], "filesystems");
  const spec = { pool: "pool", name: "data", sizeGib: 1, region: "nyc3" };
  expect(filesystem("create", { spec })).toEqual(Option.some({ spec }));
  for (const other of [{ ...spec, name: "other" }, { ...spec, pool: "other" }, {}]) expect(filesystem("create", { spec: other })).toEqual(maybeRefused);
});

describe("a call to generate", () => {
  const taken = { maybeModel: Option.some("opus"), maybeModelInstance: Option.some("one") };
  const generation = call("agentic", "generative-inference", "one", ["generate"], "inference");

  test("is with the model the run took, on the account it took it on", () => {
    expect(generation("generate", { model: "opus", prompt: "x" }, taken)).toEqual(Option.some({ model: "opus", prompt: "x", id: "one" }));
    expect(generation("generate", { prompt: "x" }, { ...taken, maybeModel: Option.none() })).toEqual(Option.some({ prompt: "x", id: "one" }));
  });

  test("is refused with another model or account, or for anything but generating", () => {
    for (const args of [{ model: "haiku" }, {}, { model: "opus", id: "one" }]) expect(generation("generate", args, taken)).toEqual(maybeRefused);
    expect(generation("generate", { model: "opus" }, { ...taken, maybeModelInstance: Option.some("two") })).toEqual(maybeRefused);
    expect(
      call(
        "agentic",
        "generative-inference",
        "*",
        ["generate"],
        "inference",
      )("generate", { model: "opus" }, { ...taken, maybeModelInstance: Option.some("*") }),
    ).toEqual(maybeRefused);
    expect(generation("capacity", { model: "opus" }, taken)).toEqual(maybeRefused);
    expect(call("agentic", "generative-inference", "one", ["generate"], "models")("generate", { model: "opus" }, taken)).toEqual(maybeRefused);
    expect(call("agentic", "generative-inference", "one", [], "inference")("generate", { model: "opus" }, taken)).toEqual(maybeRefused);
    expect(call("agentic", "embedding", "one", ["generate"], "inference")("generate", { model: "opus" }, taken)).toEqual(maybeRefused);
  });
});

describe("a call to classify", () => {
  const classification = (instance: string) => call("classifier", "classifier", instance, ["classify"], "classifiers");
  const data = { state: {}, questions: {} };

  test("is by the classifier the run took, which the call never names", () => {
    const taken = { maybeModel: Option.some("jev"), maybeModelInstance: Option.none() };
    expect(classification("jev")("classify", data, taken)).toEqual(Option.some({ ...data, id: "jev" }));
    expect(classification("jev")("classify", { ...data, id: "jev" }, taken)).toEqual(maybeRefused);
    expect(classification("other")("classify", data, taken)).toEqual(maybeRefused);
    expect(classification("jev")("get", {}, taken)).toEqual(maybeRefused);
    expect(classification("jev")("classify", { ...data, more: 1 })).toEqual(maybeRefused);
  });
});

test("a call on a service that takes data only never names an id", () => {
  const services = [
    ["object-store", "bucket", "bucket-1", "buckets"],
    ["skill-files", "library", "one", "libraries"],
  ] as const;
  expect(Arr.map(services, ([provider, type, instance, module]) => call(provider, type, instance, ["read", "write"], module)("get", { id: instance }))).toEqual(
    [maybeRefused, maybeRefused],
  );
});

test("a repository is kept by the one spelling its host answers to, and anything else as it was typed", () => {
  expect(canonicalBindingId({ provider: "git-host", type: "repository" }, "Acme/App")).toBe("acme/app");
  expect(canonicalBindingId({ provider: "git-host", type: "repository" }, "not one")).toBe("not one");
  expect(canonicalBindingId({ provider: "git-host", type: "wiki" }, "Acme/App")).toBe("Acme/App");
  expect(canonicalBindingId({ provider: "compute", type: "filesystem" }, "Pool/Data")).toBe("Pool/Data");
});

test("isSafeBoundId rejects traversal, wildcards, URL delimiters, and slash inside parts", () => {
  expect(isSafeBoundId({ id: "acme/app", reach: "acme", parts: { org: "acme", name: "app" } })).toBe(true);
  for (const bad of [
    { id: "acme/..", reach: "acme", parts: { org: "acme", name: ".." } },
    { id: "acme/.", reach: "acme", parts: { org: "acme", name: "." } },
    { id: "acme/*", reach: "acme", parts: { org: "acme", name: "*" } },
    { id: "acme/a?b", reach: "acme", parts: { org: "acme", name: "a?b" } },
    { id: "acme/a#b", reach: "acme", parts: { org: "acme", name: "a#b" } },
    { id: "acme/app", reach: "acme", parts: { org: "ac/me", name: "app" } },
  ]) {
    expect(isSafeBoundId(bad)).toBe(false);
  }
});
