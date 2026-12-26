import { Array as Arr, Option, Schema } from "effect";
import { actsOutsidePlatform, StepActivityEffects } from "../graph";

/**
 * What a workflow registered, of all that `workflowFunctions`' `workflow` answers: what each step may use, what it
 * declares of its activity (`actsOutsidePlatform`), and the package it came from.
 */
const Registered = Schema.Struct({
  graph: Schema.Struct({
    steps: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        access: Schema.OptionFromOptionalKey(
          Schema.Struct({
            services: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
            tasks: Schema.OptionFromOptionalKey(Schema.Struct({ read: Schema.Array(Schema.String) })),
          }),
        ),
        ...StepActivityEffects.fields,
      }),
    ),
  }),
});
const Packaged = Schema.Struct({ package: Schema.Struct({ version: Schema.String }) });

/** The steps that declare an `action` effect (`actsOutsidePlatform`), each by its id with its activity's title. */
export const stepsActingOutside = (registered: unknown): ReadonlyMap<string, string> =>
  new Map(
    Option.match(Schema.decodeUnknownOption(Registered)(registered), {
      onNone: () => [],
      onSome: ({ graph }) =>
        graph.steps
          .filter(actsOutsidePlatform)
          .flatMap((step) => Option.toArray(Option.map(Option.fromUndefinedOr(step.activity), ({ title }) => [step.id, title] as const))),
    }),
  );

/** What a step may use, as its own workflow registered it: none for a step or a workflow that isn't there. */
const findAccess = (registered: unknown, step: string) =>
  Option.flatMap(Schema.decodeUnknownOption(Registered)(registered), ({ graph }) =>
    Option.flatMap(
      Arr.findFirst(graph.steps, ({ id }) => id === step),
      ({ access }) => access,
    ),
  );

/** The workflows whose tasks a step may read. */
export const readsOfStep = (registered: unknown, step: string): ReadonlyArray<string> =>
  Option.getOrElse(
    Option.flatMap(findAccess(registered, step), ({ tasks }) => Option.map(tasks, ({ read }) => read)),
    () => [],
  );

/** The services a step lists, by their keys. */
export const servicesOfStep = (registered: unknown, step: string): ReadonlyArray<string> =>
  Option.getOrElse(
    Option.flatMap(findAccess(registered, step), ({ services }) => services),
    () => [],
  );

/** The version of the package a workflow was registered from, or none for one that isn't registered or came from no package. */
export const findRegisteredVersion = (registered: unknown): Option.Option<string> =>
  Option.map(Schema.decodeUnknownOption(Packaged)(registered), (one) => one.package.version);
