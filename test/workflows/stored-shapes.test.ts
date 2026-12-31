import { expect, test } from "bun:test";
import { v } from "convex/values";
import { resourceTables } from "../../src";

/**
 * The tables binding and model claims are stored in, as 6.13.1 declared them, the release before the platform stopped
 * granting at connectors. Convex refuses a schema the stored documents don't match, so a deploy of 7.0.0 over 6.13.1's
 * data, and one of 6.13.1 over 7.0.0's, each need these to be what the other declares.
 */
const BOUND_RESOURCE_6_13_1 = v.object({
  connection: v.string(),
  provider: v.string(),
  type: v.string(),
  instance: v.string(),
  immutableId: v.optional(v.string()),
});
const RESOURCE_BINDINGS_6_13_1 = v.object({
  workflow: v.string(),
  resource: v.string(),
  connection: v.string(),
  provider: v.string(),
  type: v.string(),
  instance: v.string(),
  immutableId: v.optional(v.string()),
});
const MODEL_RUN_CLAIMS_6_13_1 = v.object({
  workflow: v.string(),
  run: v.string(),
  resource: v.string(),
  binding: BOUND_RESOURCE_6_13_1,
  model: v.optional(v.string()),
  connection: v.string(),
  instance: v.string(),
});

test("stores bindings and model claims as 6.13.1 did, so either release reads what the other wrote", () => {
  expect(resourceTables.resourceBindings.validator).toEqual(RESOURCE_BINDINGS_6_13_1);
  expect(resourceTables.modelRunClaims.validator).toEqual(MODEL_RUN_CLAIMS_6_13_1);
});
