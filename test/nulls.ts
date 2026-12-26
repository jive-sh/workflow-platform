import { Schema } from "effect";

const parse = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));

/** JSON's null, for an argument that takes one. */
export const jsonNull: unknown = parse("null");

/** Fields that are null in the JSON a deployment sends or takes, to spread into an object: `{ count: 2, ...nulls("time", "wait") }`. */
export const nulls = <const Key extends string>(...keys: ReadonlyArray<Key>) =>
  Schema.decodeSync(Schema.fromJsonString(Schema.Record(Schema.Literals(keys), Schema.Null)))(`{${keys.map((key) => `"${key}":null`).join()}}`);
