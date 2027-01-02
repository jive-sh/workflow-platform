/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as admission from "../admission.js";
import type * as engine from "../engine.js";
import type * as errors from "../errors.js";
import type * as events from "../events.js";
import type * as notes from "../notes.js";
import type * as places from "../places.js";
import type * as retention from "../retention.js";
import type * as runEngine from "../runEngine.js";
import type * as steps from "../steps.js";
import type * as store from "../store.js";
import type * as tasks from "../tasks.js";
import type * as worker from "../worker.js";
import type * as workerPool from "../workerPool.js";
import type * as workflows from "../workflows.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import { anyApi, componentsGeneric } from "convex/server";

const fullApi: ApiFromModules<{
  admission: typeof admission;
  engine: typeof engine;
  errors: typeof errors;
  events: typeof events;
  notes: typeof notes;
  places: typeof places;
  retention: typeof retention;
  runEngine: typeof runEngine;
  steps: typeof steps;
  store: typeof store;
  tasks: typeof tasks;
  worker: typeof worker;
  workerPool: typeof workerPool;
  workflows: typeof workflows;
}> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
> = anyApi as any;

export const components = componentsGeneric() as unknown as {};
