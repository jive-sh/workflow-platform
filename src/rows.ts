import { ConvexError } from "convex/values";

/**
 * The most rows of one index range a transaction reads whole. Convex refuses a transaction that scans 32,000 documents
 * (https://docs.convex.dev/production/state/limits), so two such ranges and the reads around them fit in one.
 */
const MOST_ROWS = 12_000;

const tooManyRows = (what: string, most: number) =>
  new ConvexError({ tag: "TooManyRows", message: `${what} are more than the ${most} one transaction reads, so this can't tell what is past them` });

/**
 * Every row of an index range, for a reader that reads more for each row than a transaction allows `MOST_ROWS` times. One
 * that holds more than `most` is refused, as `everyRow` refuses past `MOST_ROWS`.
 */
export const everyRowUpTo = async <Row>(input: {
  readonly what: string;
  readonly most: number;
  readonly take: (most: number) => Promise<ReadonlyArray<Row>>;
}): Promise<ReadonlyArray<Row>> => {
  const rows = await input.take(input.most + 1);
  if (rows.length > input.most) throw tooManyRows(input.what, input.most);
  return rows;
};

/** Every row of an index range. One that holds more than `MOST_ROWS` is refused: rows left out would count as not there. */
export const everyRow = <Row>(what: string, take: (most: number) => Promise<ReadonlyArray<Row>>): Promise<ReadonlyArray<Row>> =>
  everyRowUpTo({ what, most: MOST_ROWS, take });

/**
 * The rows of an index range in its order, for a reader that stops at what it looks for. The first `usual` are read, and
 * the range up to `MOST_ROWS` only when the reader goes on past them; going on past those too is refused, as `everyRow` is.
 */
export async function* rowsUntilFound<Row>(input: {
  readonly what: string;
  readonly usual: number;
  readonly take: (most: number) => Promise<ReadonlyArray<Row>>;
}): AsyncGenerator<Row, void> {
  const first = await input.take(input.usual);
  yield* first;
  if (first.length < input.usual) return;
  const rows = await input.take(MOST_ROWS + 1);
  yield* rows.slice(input.usual, MOST_ROWS);
  if (rows.length > MOST_ROWS) throw tooManyRows(input.what, MOST_ROWS);
}
