import { Effect } from "effect";
import type { Id, TableNames } from "../component/_generated/dataModel";
import type { IWorkflowStore } from "../component/store";

/** What a proxy with nothing behind it answers is of any type. */
const answeredBy = (get: (name: string) => unknown): IWorkflowStore =>
  new Proxy(Object.create(Object.prototype), { get: (_target, name) => get(String(name)) });

/** A store that has only these answers. The engine calling anything else fails, saying `refusal` and what it called. */
export const storeOfAnswers = ({ answers, refusal }: { readonly answers: Readonly<Record<string, unknown>>; readonly refusal: string }): IWorkflowStore =>
  answeredBy((name) => (name in answers ? answers[name] : () => Effect.die(new Error(`${refusal} ${name}`))));

/** An answer that keeps what it was called with and says nothing. */
export const kept =
  <Args>(keep: (args: Args) => unknown) =>
  (args: Args) =>
    Effect.sync(() => {
      keep(args);
    });

const isId = <Table extends TableNames>(value: string): value is Id<Table> => value.length > 0;
/** The id of a row that only a test's own store knows. */
export const idOf = <Table extends TableNames>(value: string): Id<Table> => {
  if (!isId<Table>(value)) throw new Error("an id has a name");
  return value;
};
