import { describe, expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import { boundCallResolver, isSafeBoundId, type BoundCall } from "../../src";
import { PROVIDERS } from "./providers";

const { canonicalBindingId, findBoundArguments, pinnedPermissionsOf, requiresImmutableId } = boundCallResolver(PROVIDERS);

/**
 * What a run's call reaches: only the instance its workflow is bound to, by the operations the workflow declared a
 * permission for, and by the immutable id the binding stores, where it stores one (`more`).
 */
const call =
  (provider: string, type: string, instance: string, permissions: ReadonlyArray<string>, module: string, binding: object = {}) =>
  (operation: string, args: Readonly<Record<string, unknown>> = {}, more: Taken = NONE): Option.Option<unknown> =>
    findBoundArguments({ binding: { provider, type, connection: "c:1", instance, ...binding }, permissions, module, operation, args, ...more });
type Taken = Pick<BoundCall, "maybeModel" | "maybeModelInstance">;
const NONE: Taken = { maybeModel: Option.none(), maybeModelInstance: Option.none() };
const maybeRefused = Option.none();

describe("a call on a bound repository", () => {
  const repository = call("git-host", "repository", "acme/app", ["read", "write-source", "administer"], "repositories");

  test("is on that repository, named or not, in any case", () => {
    expect(repository("get")).toEqual(Option.some({ id: "acme/app" }));
    expect(repository("get", { id: "Acme/App" })).toEqual(Option.some({ id: "acme/app" }));
    expect(repository("update", { changes: { description: "New." } })).toEqual(Option.some({ id: "acme/app", changes: { description: "New." } }));
    expect(repository("compare", { other: "Acme/App" })).toEqual(Option.some({ other: "acme/app", id: "acme/app" }));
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

describe("a call on a repository bound with its immutable id", () => {
  const repository = call("git-host", "repository", "acme/app", ["read", "write-source", "administer"], "repositories", { immutableId: "101" });

  test("reaches it by that id alone, so a repository that took its name since is never reached", () => {
    expect(repository("get")).toEqual(Option.some({ id: "101" }));
    expect(repository("get", { id: "Acme/App" })).toEqual(Option.some({ id: "101" }));
    expect(repository("remove", { id: "acme/app" })).toEqual(Option.some({ id: "101" }));
    expect(repository("update", { changes: { description: "New." } })).toEqual(Option.some({ id: "101", changes: { description: "New." } }));
  });

  test("swaps every other id the call names that is the bound repository, and refuses one that names anything else", () => {
    expect(repository("compare", { other: "Acme/App" })).toEqual(Option.some({ other: "101", id: "101" }));
    expect(repository("compare", { other: "acme/app", id: "acme/app" })).toEqual(Option.some({ other: "101", id: "101" }));
    for (const other of ["acme/other", "101", 101]) expect(repository("compare", { other })).toEqual(maybeRefused);
  });

  test("is refused where the step names the id instead of the repository, or another repository", () => {
    for (const id of ["101", "acme/other", "other/app"]) expect(repository("get", { id })).toEqual(maybeRefused);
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
    const pinned = call("agentic", "generative-inference", "one", ["generate"], "inference", { immutableId: "acct-1" });
    expect(pinned("generate", { model: "opus", prompt: "x" }, taken)).toEqual(Option.some({ model: "opus", prompt: "x", id: "acct-1" }));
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

test("a type whose connector answers an immutable id requires one, and no other type does", () => {
  expect(requiresImmutableId({ provider: "git-host", type: "repository" })).toBe(true);
  for (const declared of [
    { provider: "compute", type: "filesystem" },
    { provider: "object-store", type: "bucket" },
    { provider: "classifier", type: "classifier" },
    { provider: "git-host", type: "wiki" },
    { provider: "agentic", type: "generative-inference" },
  ]) {
    expect(requiresImmutableId(declared)).toBe(false);
  }
});

test("a binding pins the permissions its provider names, of those the workflow declares, and no other", () => {
  const repository = { provider: "git-host", type: "repository" };
  expect(pinnedPermissionsOf({ ...repository, permissions: ["read", "write-source"] })).toEqual(["write-source"]);
  expect(pinnedPermissionsOf({ ...repository, permissions: ["read"] })).toEqual([]);
  expect(pinnedPermissionsOf({ provider: "compute", type: "filesystem", permissions: ["mount", "administer"] })).toEqual(["mount"]);
  expect(pinnedPermissionsOf({ provider: "object-store", type: "bucket", permissions: ["read", "write"] })).toEqual([]);
  expect(pinnedPermissionsOf({ provider: "git-host", type: "wiki", permissions: ["write-source"] })).toEqual([]);
  expect(pinnedPermissionsOf({ provider: "wiki-host", type: "repository", permissions: ["write-source"] })).toEqual([]);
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
