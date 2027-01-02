import { expect, test } from "bun:test";
import { Option } from "effect";
import {
  centerOnSymbol,
  entryView,
  gridOrigin,
  gridSpacing,
  panView,
  revealBox,
  steerDestination,
  zoomView,
  type Destination,
  type DestinationAction,
  type DestinationEvent,
} from "../../dashboard/activity-transform";

const initial = entryView({ width: 390, entry: 510.25, maybeCard: Option.none(), maybePrevious: Option.none() });

test("redraws follow the start until a pan on either axis or a zoom", () => {
  expect(initial.x).toBe(-315.25);
  const layout = { width: 390, entry: 50, maybeCard: Option.none() };
  expect(entryView({ ...layout, maybePrevious: Option.some(initial) }).x).toBe(145);
  for (const previous of [
    panView({ view: initial, dx: 0, dy: 0.25 }),
    panView({ view: initial, dx: -1, dy: 0 }),
    zoomView({ view: initial, requested: 2, from: { x: 10, y: 15 }, to: { x: 10, y: 15 } }),
  ]) {
    expect(entryView({ ...layout, maybePrevious: Option.some(previous) })).toEqual(previous);
  }
  expect(entryView({ ...layout, maybePrevious: Option.none() })).toMatchObject({ x: 145, y: 0, scale: 1 });
});

test("reset uses the latest entry at 100% and resumes following layout changes", () => {
  const panned = panView({ view: initial, dx: -10_000, dy: 10_000 });
  const zoomed = zoomView({ view: panned, requested: 2, from: { x: 80, y: 120 }, to: { x: 80, y: 120 } });
  const snapshot = { width: 320, entry: 580.5, maybeCard: Option.none() };
  expect(entryView({ ...snapshot, maybePrevious: Option.some(zoomed) })).toEqual(zoomed);

  const centered = entryView({ ...snapshot, maybePrevious: Option.none() });
  expect(centered).toMatchObject({ x: -420.5, y: 0, scale: 1 });
  expect(entryView({ width: 320, entry: 110, maybeCard: Option.none(), maybePrevious: Option.some(centered) })).toMatchObject({ x: 50, y: 0, scale: 1 });
});

// The phone's first card, as app 0.94.0 drew comment answering: four outcomes in one row make it 453 wide with its icons.
test.each([
  { name: "a card wider than the phone shows its left edge", width: 378, entry: 226, card: { left: -5, right: 448 }, x: 13 },
  { name: "a card as wide as the room fits exactly", width: 378, entry: 181, card: { left: 0, right: 362 }, x: 8 },
  { name: "a card the centred start cuts on the right moves left", width: 390, entry: 100, card: { left: 0, right: 300 }, x: 82 },
  { name: "a card the centred start cuts on the left moves right", width: 390, entry: 300, card: { left: 60, right: 340 }, x: -52 },
  { name: "a card in view keeps the start centred", width: 390, entry: 150, card: { left: 20, right: 280 }, x: 45 },
])("$name", ({ width, entry, card, x }) => {
  const opened = entryView({ width, entry, maybeCard: Option.some(card), maybePrevious: Option.none() });
  expect(opened).toEqual({ x, y: 0, scale: 1, followStart: true });
  expect(x + card.left).toBeGreaterThanOrEqual(8);
  // A reader who pans keeps that view when the layout changes.
  const panned = panView({ view: opened, dx: -40, dy: 0 });
  expect(entryView({ width, entry, maybeCard: Option.some(card), maybePrevious: Option.some(panned) })).toEqual(panned);
});

test("start and end symbols land at the visible center without changing zoom after a pan", () => {
  for (const scale of [0.2, 0.8, 1.25, 4]) {
    const view = panView({ view: { ...initial, scale }, dx: 2300, dy: -810 });
    const canvas = { left: 21, top: 180, right: 411, bottom: 815 };
    for (const { x, y, diameter } of [
      { x: 93, y: 18.75, diameter: 15 },
      { x: 521.25, y: 872, diameter: 23 },
    ]) {
      const left = canvas.left + x * scale;
      const top = canvas.top + 14 + y * scale;
      const symbol = { left: left + view.x, top: top + view.y, width: diameter * scale, height: diameter * scale };
      const next = centerOnSymbol({ view, canvas, symbol, visible: { ...canvas, right: 395, bottom: 570 } });
      expect(next.scale).toBe(scale);
      expect(left + next.x + symbol.width / 2).toBeCloseTo(208);
      expect(top + next.y + symbol.height / 2).toBeCloseTo(375);
      expect(entryView({ width: 390, entry: 42, maybeCard: Option.none(), maybePrevious: Option.some(next) })).toEqual(next);
    }
  }
});

test("a tooltip outside the view is revealed by the smallest pan at the same zoom", () => {
  const view = { ...initial, scale: 1.25 };
  const canvas = { left: 0, top: 100, right: 390, bottom: 700 };
  const reveal = (box: { left: number; top: number; right: number; bottom: number }) => {
    const next = revealBox({ view, canvas, box, visible: { ...canvas, bottom: 500 }, margin: 8 });
    expect(next.scale).toBe(view.scale);
    return { dx: next.x - view.x, dy: next.y - view.y };
  };
  const inside = { left: 8, top: 108, right: 208, bottom: 188 };
  expect(revealBox({ view, canvas, box: inside, visible: canvas, margin: 8 })).toBe(view);
  expect(reveal({ ...inside, left: -192, right: 8 })).toEqual({ dx: 200, dy: 0 });
  expect(reveal({ left: 300, top: 450, right: 400, bottom: 530 })).toEqual({ dx: -18, dy: -38 });
  // A panel zoomed past the view already fills it, or stops at its nearest edge.
  expect(reveal({ ...inside, left: -50, right: 600 })).toEqual({ dx: 0, dy: 0 });
  expect(reveal({ ...inside, left: 60, right: 700 })).toEqual({ dx: -52, dy: 0 });
});

test("panning far beyond the graph in both directions preserves fractional pixels", () => {
  const far = panView({ view: initial, dx: 100_000_000.25, dy: -100_000_000.5 });
  expect(far.x).toBe(99_999_685);
  expect(far.y).toBe(-100_000_000.5);
  const back = panView({ view: far, dx: -200_000_000.5, dy: 200_000_001 });
  expect(back.x).toBe(-100_000_315.5);
  expect(back.y).toBe(100_000_000.5);
  expect(panView({ view: back, dx: 100_000_000.25, dy: -100_000_000.5 })).toMatchObject({ x: initial.x, y: 0 });
});

test("a moving pinch midpoint stays over the same graph point even at both zoom limits", () => {
  const from = { x: 130.75, y: 209.25 };
  const to = { x: 120, y: 234.75 };
  const view = panView({ view: initial, dx: 125, dy: -421 });
  const enlarged = zoomView({ view, from, to, requested: 20 });
  expect(enlarged.scale).toBe(4);
  const reduced = zoomView({ view: enlarged, from: to, to, requested: 0.01 });
  expect(reduced.scale).toBe(0.2);
  for (const next of [enlarged, reduced]) {
    expect((to.x - next.x) / next.scale).toBeCloseTo(from.x - view.x, 8);
    expect((to.y - next.y) / next.scale).toBeCloseTo(from.y - view.y, 8);
  }
});

test("repeated cursor zooms and their inverses return to the same position", () => {
  const from = { x: 212.3, y: 183.8 };
  let view = initial;
  for (let i = 0; i < 100; i++) {
    view = zoomView({ view, from, to: from, requested: 1.234 });
    view = zoomView({ view, from, to: from, requested: 1 });
  }
  expect(view.x).toBeCloseTo(initial.x, 8);
  expect(view.y).toBeCloseTo(initial.y, 8);
});

test("the grid stays aligned with the graph after panning across fractional tiles in either direction", () => {
  for (const scale of [0.2, 1.234, 4]) {
    const pitch = gridSpacing * scale;
    const x = 1_000_000.25;
    const y = -2_000_000.75;
    const origin = gridOrigin({ x, y, scale });
    for (const offset of [origin.x, origin.y]) {
      expect(offset).toBeLessThanOrEqual(0);
      expect(offset).toBeGreaterThanOrEqual(-pitch);
    }
    for (const tiles of [(x - origin.x) / pitch, (y - origin.y) / pitch]) {
      expect(tiles).toBeCloseTo(Math.round(tiles), 8);
    }
  }
});

const press = (target: string, question: number): DestinationEvent<string> => ({ kind: "press", target, question });
const layout = (question: number): DestinationEvent<string> => ({ kind: "layout", question });
const answer = (question: number): DestinationEvent<string> => ({ kind: "answer", question });
const readerMove: DestinationEvent<string> = { kind: "move", mover: "reader" };
/** Following the start on a new layout, or holding an open tooltip in place. */
const viewMove: DestinationEvent<string> = { kind: "move", mover: "view" };
const said = (action: DestinationAction<string>) =>
  action.kind === "none" ? "-" : action.kind === "ask" ? "ask " + action.question : "center " + action.target;

// The app answers a while after it is asked. A new width lays the steps out again, which shows the new layout and then refits an open model box.
test.each([
  { name: "a press centers its symbol when the answer comes", events: [press("start", 1), answer(1)], said: ["ask 1", "center start"] },
  {
    name: "the move back to the start on a new width keeps a waiting press",
    events: [press("start", 1), viewMove, layout(2), answer(1), answer(2)],
    said: ["ask 1", "-", "ask 2", "-", "center start"],
  },
  {
    name: "answers that come in the other order still end with the newest",
    events: [press("end", 1), layout(2), answer(2), answer(1)],
    said: ["ask 1", "ask 2", "center end", "-"],
  },
  {
    name: "a new width just after the answer centers the symbol again",
    events: [press("start", 1), answer(1), viewMove, layout(2), answer(2)],
    said: ["ask 1", "center start", "-", "ask 2", "center start"],
  },
  {
    name: "a tooltip held in place during the new layout keeps a waiting press",
    events: [press("start", 1), layout(2), viewMove, answer(2)],
    said: ["ask 1", "ask 2", "-", "center start"],
  },
  { name: "the reader's move before the answer wins", events: [press("start", 1), readerMove, answer(1)], said: ["ask 1", "-", "-"] },
  {
    name: "the reader's move after a new width wins over both answers",
    events: [press("start", 1), layout(2), readerMove, answer(1), answer(2)],
    said: ["ask 1", "ask 2", "-", "-", "-"],
  },
  {
    name: "after the reader moves, a new width leaves the view alone",
    events: [press("start", 1), answer(1), readerMove, layout(2)],
    said: ["ask 1", "center start", "-", "-"],
  },
  {
    name: "a second press wins over the first one's answer",
    events: [press("start", 1), press("end", 2), answer(1), answer(2)],
    said: ["ask 1", "ask 2", "-", "center end"],
  },
  { name: "a new width before any press asks nothing", events: [layout(1), viewMove, answer(1)], said: ["-", "-", "-"] },
])("$name", ({ events, said: expected }) => {
  let destination: Destination<string> = { kind: "none" };
  const actions: string[] = [];
  for (const event of events) {
    const steered: { destination: Destination<string>; action: DestinationAction<string> } = steerDestination({ destination, event });
    destination = steered.destination;
    actions.push(said(steered.action));
  }
  expect(actions).toEqual([...expected]);
});
