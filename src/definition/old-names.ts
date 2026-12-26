/**
 * The names a definition had in version 4, each with its name now. Every input is spread over an object of defaults, and TypeScript
 * doesn't look for unknown names in what is spread or in a union. So an old one would leave the default in its place without a word:
 * a step without its retries, a workflow without its lock.
 */
const STEP = { activity: "maybeActivity", machine: "maybeMachine", retries: "maybeRetries", retention: "maybeRetention", collect: "maybeCollect" };
export const OLD_NAMES = {
  workflow: {
    title: "maybeTitle",
    description: "maybeDescription",
    package: "maybePackage",
    retention: "maybeRetention",
    inProgress: "maybeInProgress",
    review: "maybeReview",
  },
  inProgress: { per: "maybePer" },
  event: { title: "maybeTitle", source: "maybeSource", resumes: "maybeResumes", fields: "turnFields" },
  line: { limit: "maybeLimit" },
  step: STEP,
  codeStep: { ...STEP, modelGroup: "step.decision's modelGroup" },
  decisionStep: { machine: STEP.machine, retries: STEP.retries, retention: STEP.retention },
  activity: { question: "maybeQuestion" },
  task: { files: "TaskSchema.makeWithFiles's files" },
} as const;

/** Refuses what a definition still says under a name of version 4. */
export const refuseOldNames = (what: string, input: object, names: Readonly<Record<string, string>>): void => {
  const old = Object.entries(names).filter(([name]) => Object.hasOwn(input, name));
  if (old.length === 0) return;
  const renamed = old.map(([name, now]) => `${name} is ${now} now`).join(", ");
  throw new TypeError(`${what} is written for version 4 of @jive-sh/workflow-platform: ${renamed}. See "Upgrading to 5.0" in its README`);
};
