import { Option } from "effect";
import type { WorkflowPackage } from "../graph";

/**
 * Whether this version of the platform made a step. A package built with version 4 brings its own copy of the platform, and
 * its steps leave out what they don't have, where a step of this version says so. Read as one of this version, such a step
 * would lose its model group and its retries without a word.
 */
export const isOfThisVersion = (step: { readonly maybeActivity: unknown }): boolean => Option.isOption(step.maybeActivity);

/** What to do about a step or an outcome of another version, naming the package it comes from where that is recorded. */
export const needsRebuild = (what: string, maybePackage: Option.Option<WorkflowPackage>): string => {
  const source = Option.match(maybePackage, { onNone: () => "the package it comes from", onSome: ({ name, version }) => `${name} ${version}` });
  return `${what} was built with version 4 of @jive-sh/workflow-platform, which this version can't run: rebuild ${source} with @jive-sh/workflow-platform 5`;
};
