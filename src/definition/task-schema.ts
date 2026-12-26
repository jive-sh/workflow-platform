import type { Schema } from "effect";
import { OLD_NAMES, refuseOldNames } from "./old-names";

/** A schema of a task's attribute fields: an object, encoded to JSON-safe values for Convex. */
export type FieldsSchema = Schema.Codec<object, object>;

/** A workflow's task: attribute fields stored in Convex, and the names of the files it carries in the workflow's file store. */
export interface TaskSchema<Fields extends FieldsSchema> {
  readonly fields: Fields;
  readonly files: ReadonlyArray<string>;
}

/** A task that carries no files. */
export const make = <Fields extends FieldsSchema>(input: { readonly fields: Fields }): TaskSchema<Fields> => {
  refuseOldNames("a task schema", input, OLD_NAMES.task);
  return { fields: input.fields, files: [] };
};

/** A task that carries files, by their names. */
export const makeWithFiles = <Fields extends FieldsSchema>(input: TaskSchema<Fields>): TaskSchema<Fields> => ({ fields: input.fields, files: input.files });
