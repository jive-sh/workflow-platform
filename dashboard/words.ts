// Every figure and name the workflow views show, in words with its unit. No meaning rests on colour
// alone, so each badge, slice and panel line says what it means in words.
import { Array as Arr, Option, Record } from "effect";
import type { ActivityModel } from "../src/activity";
import type { GraphStep } from "../src/graph";

const number = (value: number): string => value.toLocaleString("en-US");

/** "1.2 million", or the number itself below a million. */
export const millions = (value: number): string => (value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)} million` : number(value));

/** "1.2 M tokens", "35 k tokens", "812 tokens". */
export const tokenWords = (tokens: number): string =>
  tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)} M tokens` : tokens >= 1_000 ? `${Math.round(tokens / 1_000)} k tokens` : `${tokens} tokens`;

/** "$12.40", "$0.83", "under $0.01". */
export const dollars = (usd: number): string => (usd > 0 && usd < 0.01 ? "under $0.01" : `$${usd.toFixed(2)}`);

/** "2 days 1 h", "23 min", "4 min 12 s". */
export const duration = (ms: number): string => {
  const seconds = Math.round(ms / 1000);
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (days > 0) return hours > 0 ? `${days} day${days === 1 ? "" : "s"} ${hours} h` : `${days} day${days === 1 ? "" : "s"}`;
  if (hours > 0) return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`;
  if (minutes > 0) return rest > 0 && minutes < 10 ? `${minutes} min ${rest} s` : `${minutes} min`;
  return `${rest} s`;
};

export { number };

/** A workflow's name in words: "matchAFunction" is "Match a function". */
export const workflowWords = (workflow: string): string => {
  const words = workflow
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** The platform's own worker services in words. An organization adds its own (`serviceWords`); any other is shown by its key. */
export const PLATFORM_SERVICE_WORDS: Readonly<Record<string, string>> = {
  AgentRunner: "agents",
  FileStore: "files",
  ProgramBuild: "program builds",
  Tasks: "tasks",
};

/** A step's declared access in words: what its code can use, and whose tasks it can read and change. */
export const accessWords = (step: GraphStep, serviceWords: Readonly<Record<string, string>> = {}): ReadonlyArray<string> => {
  const maybeSubWorkflow = Option.fromUndefinedOr(step.workflow);
  if (Option.isSome(maybeSubWorkflow))
    return [`Access: this step's code runs inside the ${workflowWords(maybeSubWorkflow.value.name)} workflow, and each of its steps declares its own.`];
  const maybeAccess = Option.fromUndefinedOr(step.access);
  if (Option.isNone(maybeAccess)) return ["Access: not declared."];
  const access = maybeAccess.value;
  const tasks = Option.getOrElse(Option.fromUndefinedOr(access.tasks), () => ({ read: [], write: [] }));
  const serviceName = (service: string) =>
    Option.getOrElse(
      Option.orElse(Record.get(serviceWords, service), () => Record.get(PLATFORM_SERVICE_WORDS, service)),
      () => service,
    );
  const list = (items: ReadonlyArray<string>) => (items.length === 0 ? "nothing" : items.join(", "));
  return [
    `Can use: ${list(access.services.map(serviceName))}.`,
    `Can read tasks of: ${list(tasks.read.map(workflowWords))}.`,
    `Can change tasks of: ${list(tasks.write.map(workflowWords))}.`,
  ];
};

/**
 * A model group's choices in priority order, each named as a finished run names its model ("claude-opus-5-5 via First account"):
 * with the account the diagram's latest readings show for that choice, and alone where they show none. Readings of other
 * choices than the declared ones, such as a report from before a change to the group, name no account. Pure.
 */
export const modelChoiceWords = ({
  choices,
  maybeReadings,
}: {
  readonly choices: ReadonlyArray<{ readonly model: string }>;
  readonly maybeReadings: Option.Option<ReadonlyArray<Pick<ActivityModel, "name" | "connector">>>;
}): ReadonlyArray<string> => {
  const maybeSame = Option.filter(
    maybeReadings,
    (readings) => readings.length === choices.length && Arr.zip(readings, choices).every(([reading, { model }]) => reading.name === model),
  );
  return choices.map(({ model }, index) => {
    const maybeReading = Option.flatMap(maybeSame, (readings) => Arr.get(readings, index));
    const maybeAccount = Option.filter(
      Option.flatMap(maybeReading, (reading) => Option.fromUndefinedOr(reading.connector)),
      (account) => account.length > 0,
    );
    return Option.match(maybeAccount, { onNone: () => model, onSome: (account) => `${model} via ${account}` });
  });
};
