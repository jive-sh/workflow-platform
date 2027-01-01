import { Option, Schema } from "effect";
import type { Launch } from "./tables";

/**
 * The stateless machine contract of `jive-resource-provider-compute` 0.8.0, as the launcher uses it: the connector creates,
 * reads, destroys and lists a machine by the worker id the launcher chose, and the launch row keeps the machine's run.
 */

/** How long after `createMachine` was sent an empty listing of the machine's label is still no proof that none was made. */
export const CREATE_SETTLE_MS = 5 * 60_000;

/** How long the file of a machine's reported output is kept after its report was taken. */
export const MACHINE_OUTPUT_KEPT_MS = 7 * 24 * 60 * 60_000;

/** The longest a removal that left something waits before it is tried again. */
export const REMOVAL_RETRY_CAP_MS = 60 * 60_000;

/** The most of a task's output a machine's report carries: its end (`MACHINE_REPORT_OUTPUT_BYTES` of the compute provider). */
export const MACHINE_REPORT_OUTPUT_BYTES = 64 * 1024;

/** How often the wake looks for machines listed after they were confirmed gone. Expired output files go on every wake. */
export const HOURLY_MS = 60 * 60_000;

/** How far back the hourly look for machines listed after they were confirmed gone reaches. */
export const LISTED_AFTER_GONE_MS = 24 * 60 * 60_000;
/** The most launches that hourly look reads: a bound on what it costs. */
export const LISTED_AFTER_GONE_READS = 256;

/** How long a removal that left something for the `attempts`-th time in a row waits: 1, 2, 4 … minutes, at most an hour. Pure. */
export const removalDelayOf = (attempts: number): number => Math.min(2 ** Math.max(0, attempts - 1) * 60_000, REMOVAL_RETRY_CAP_MS);

type Receipt = NonNullable<Launch["receipt"]>;
export type MachineReceipt = Extract<Receipt, { readonly getMachine: string }>;

/** Whether a receipt is of a machine started through the stateless contract, whose run its launch row keeps. */
export const isMachineReceipt = (receipt: Receipt): receipt is MachineReceipt => "getMachine" in receipt;

/** A launch's machine receipt, or none for a launch started through the connector's bound operations or not yet claimed. */
export const machineReceiptOf = (row: Launch): Option.Option<MachineReceipt> => Option.filter(Option.fromUndefinedOr(row.receipt), isMachineReceipt);

/** What the connector answers about one machine, read no further than the launcher acts on it. */
const Machine = Schema.Struct({ id: Schema.String, state: Schema.Literals(["starting", "running", "stopped"]) });
const MachineAnswer = Schema.Union([
  Schema.Struct({ status: Schema.Literal("created"), machine: Machine, account: Schema.String }),
  Schema.Struct({ status: Schema.Literal("found"), machine: Machine, account: Schema.String }),
  Schema.Struct({ status: Schema.Literal("gone") }),
  Schema.Struct({ status: Schema.Literal("pending"), reason: Schema.String }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
]);
export type MachineAnswer = typeof MachineAnswer.Type;

const OUTSIDE_CONTRACT: MachineAnswer = { status: "refused", reason: "the connector answered outside the machine contract" };
/** A connector's answer to a machine call, or a refusal saying it answered outside the contract, which no connector of it does. */
export const machineAnswerOf = (answer: unknown): MachineAnswer => Option.getOrElse(Schema.decodeUnknownOption(MachineAnswer)(answer), () => OUTSIDE_CONTRACT);

const Listed = Schema.Struct({ status: Schema.Literal("listed"), machines: Schema.Array(Schema.Struct({ id: Schema.String })) });

/** The worker ids a connector's `listMachines` answered, or none for any other answer. */
export const listedMachinesOf = (answer: unknown): Option.Option<ReadonlyArray<string>> =>
  Option.map(Schema.decodeUnknownOption(Listed)(answer), ({ machines }) => machines.map(({ id }) => id));

/** 32 random bytes in hexadecimal: a machine's one-time report secret. */
export const reportSecret = (): string => Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Whether two hashes are the same, in a time that doesn't depend on where they first differ. Pure. */
export const isSameHash = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return difference === 0;
};

/** How a launch ended by its machine's report: `timedOut` when it says so, `succeeded` for exit 0, `failed` otherwise. Pure. */
export const reportedResultOf = (report: { readonly timedOut: boolean; readonly maybeExitCode: Option.Option<number> }): string =>
  report.timedOut ? "timedOut" : Option.contains(report.maybeExitCode, 0) ? "succeeded" : "failed";

/** The text of a report's base64 output, its last `MACHINE_REPORT_OUTPUT_BYTES`; none for what isn't base64 of at most that much. Pure. */
export const reportedOutputOf = (base64: string): Option.Option<string> => {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length > Math.ceil((MACHINE_REPORT_OUTPUT_BYTES * 4) / 3) + 4) return Option.none();
  const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  return Option.some(new TextDecoder().decode(bytes.slice(Math.max(0, bytes.length - MACHINE_REPORT_OUTPUT_BYTES))));
};
