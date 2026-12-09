import { expect, test } from "bun:test"
import { type DiagramPanGroup, linkDiagramPanning } from "./linked-panning"

const diagram = (input: { readonly group: DiagramPanGroup; readonly scale: number }) => {
  let viewport = { x: 0, y: 0, scale: input.scale }
  let notify = () => {}
  const move = (next: typeof viewport) => {
    viewport = next
    notify()
  }
  const scroll = ({ dx, dy }: { readonly dx: number; readonly dy: number }) =>
    move({ ...viewport, x: viewport.x + dx, y: viewport.y + dy })
  const link = linkDiagramPanning({
    group: input.group,
    viewport: () => viewport,
    scroll,
    onViewportChange: (listener) => {
      notify = listener
      return () => { notify = () => {} }
    },
  })
  return { ...link, scroll, move, viewport: () => viewport }
}

test("pans either diagram by the same screen distance at its own scale", () => {
  const group: DiagramPanGroup = new Set()
  const current = diagram({ group, scale: 0.75 })
  const proposed = diagram({ group, scale: 1.25 })
  current.scroll({ dx: 10, dy: -15 })
  proposed.scroll({ dx: -6, dy: 12 })
  expect(current.viewport()).toEqual({ x: 4, y: -3, scale: 0.75 })
  expect(proposed.viewport()).toEqual({ x: 4, y: -3, scale: 1.25 })
})

test("keeps zoom and Fit local and disconnects a diagram on close", () => {
  const group: DiagramPanGroup = new Set()
  const current = diagram({ group, scale: 1 })
  const proposed = diagram({ group, scale: 1 })
  current.move({ x: 54, y: 30, scale: 2 })
  current.locally(() => current.move({ x: 0, y: 0, scale: 2 }))
  expect(proposed.viewport()).toEqual({ x: 0, y: 0, scale: 1 })
  current.destroy()
  current.scroll({ dx: 12, dy: 4 })
  proposed.scroll({ dx: 24, dy: 8 })
  expect(current.viewport()).toEqual({ x: 12, y: 4, scale: 2 })
  expect(proposed.viewport()).toEqual({ x: 24, y: 8, scale: 1 })
})
