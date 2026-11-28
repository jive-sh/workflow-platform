import type { Schema } from "effect"

/** A schema of a task's attribute fields: an object, encoded to JSON-safe values for Convex. */
export type FieldsSchema = Schema.Codec<Record<string, any>, Record<string, any>>

/** A workflow's task: attribute fields stored in Convex, and the names of the files it carries in the workflow's file store. */
export interface TaskSchema<Fields extends FieldsSchema> {
  readonly fields: Fields
  readonly files: ReadonlyArray<string>
}

export const make = <Fields extends FieldsSchema>(input: { readonly fields: Fields; readonly files?: ReadonlyArray<string> }): TaskSchema<Fields> => ({
  fields: input.fields,
  files: input.files ?? [],
})
