// The part of the diagram the view fits to its frame: everything drawn and every badge, with a margin round both.

export interface Box {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** The smallest box holding `drawn` and every one of `badges`, all in diagram units, widened by `margin` on each side. */
export const fittedBox = (input: { readonly drawn: Box; readonly badges: ReadonlyArray<Box>; readonly margin: number }): Box => {
  const all = [input.drawn, ...input.badges]
  const left = Math.min(...all.map((box) => box.x))
  const top = Math.min(...all.map((box) => box.y))
  const right = Math.max(...all.map((box) => box.x + box.width))
  const bottom = Math.max(...all.map((box) => box.y + box.height))
  return { x: left - input.margin, y: top - input.margin, width: right - left + 2 * input.margin, height: bottom - top + 2 * input.margin }
}
