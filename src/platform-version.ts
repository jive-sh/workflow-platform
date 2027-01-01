import { Array as Arr, Option, Record } from "effect";
import manifest from "../package.json" with { type: "json" };

/**
 * This copy of the platform's version, as its package was stamped when it was published (`6.3.0`, or `6.3.0-preview-<sha>`
 * for a preview). Read from the package's own manifest, so the copy an organization's server installed says its own version.
 */
export const PLATFORM_VERSION: string = manifest.version;

/**
 * The key under which a worker states, among `take`'s `packageVersions`, the platform version it runs: the platform's own
 * package name, which names no workflow. A server before 8.4.0 reads only the versions of the workflows a take's steps
 * name, so it never sees the key. A run's refresh (`reportOnly`) and `reportModels` read every key as a workflow, so a
 * worker never sends it there, and a server from 8.4.0 leaves it out of both.
 */
export const STATED_PLATFORM_VERSION_KEY: string = manifest.name;

/** The versions of the workflows a worker named in `packageVersions`: every key but the platform version it states. */
export const workflowVersionsOf = (versions: Readonly<Record<string, string>>): Readonly<Record<string, string>> =>
  Record.remove(versions, STATED_PLATFORM_VERSION_KEY);

/** The platform version a worker states in `packageVersions`: none from a worker before 8.4.0, which states none. */
export const statedPlatformVersionOf = (versions: Readonly<Record<string, string>>): Option.Option<string> => Record.get(versions, STATED_PLATFORM_VERSION_KEY);

/** A release's number, of a version of the platform. A preview (`8.4.0-preview-<sha>`) is of the release it names. */
interface Release {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}
const releaseOf = (version: string): Option.Option<Release> =>
  Option.flatMap(Option.fromNullOr(/^(\d+)\.(\d+)\.(\d+)(?:-|$)/.exec(version)), (parts) =>
    Option.map(Option.all({ major: Arr.get(parts, 1), minor: Arr.get(parts, 2), patch: Arr.get(parts, 3) }), (numbers) => Record.map(numbers, Number)),
  );
const isAtLeast = (release: Release, first: Release): boolean => {
  if (release.major !== first.major) return release.major > first.major;
  if (release.minor !== first.minor) return release.minor > first.minor;
  return release.patch >= first.patch;
};

/** The first release whose worker runs an organization's classifier beside a writer of its own machine. */
const RUNS_ORGANIZATION_CLASSIFIER_BESIDE_LOCAL_WRITER = "8.4.0";

/**
 * Whether a worker that states `maybeStated` as its platform version runs a step whose writer is its machine's own and
 * whose classifier is the organization's. A worker before that release refuses such a run, and its refusal would use one
 * of the task's tries, so the server never gives it one. A worker that states no version, or none it can read, is such
 * a worker. Pure.
 */
export const runsOrganizationClassifierBesideLocalWriter = (maybeStated: Option.Option<string>): boolean => {
  const maybeReleases = Option.all({ stated: Option.flatMap(maybeStated, releaseOf), first: releaseOf(RUNS_ORGANIZATION_CLASSIFIER_BESIDE_LOCAL_WRITER) });
  return Option.exists(maybeReleases, ({ stated, first }) => isAtLeast(stated, first));
};
