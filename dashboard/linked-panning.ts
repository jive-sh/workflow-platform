interface PanDelta {
  readonly dx: number;
  readonly dy: number;
}

type Pan = (delta: PanDelta) => void;

/** Each diagram pans by the same number of screen pixels, at its own zoom. */
export type DiagramPanGroup = Set<Pan>;

interface Viewport {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

/** Connects one canvas to a group and keeps zoom, reset and layout changes local. */
export function linkDiagramPanning(input: {
  readonly group: DiagramPanGroup;
  readonly viewport: () => Viewport;
  readonly scroll: Pan;
  readonly onViewportChange: (listener: () => void) => () => void;
}) {
  let previous = input.viewport();
  let local = false;
  const locally = (change: () => void) => {
    const wasLocal = local;
    local = true;
    try {
      change();
    } finally {
      // A native scroller delivers its scroll event after this call returns.
      previous = input.viewport();
      local = wasLocal;
    }
  };
  const follow: Pan = (delta) => locally(() => input.scroll(delta));
  input.group.add(follow);
  const unsubscribe = input.onViewportChange(() => {
    const before = previous;
    previous = input.viewport();
    if (local || before.scale !== previous.scale) return;
    const dx = previous.x - before.x;
    const dy = previous.y - before.y;
    if (dx === 0 && dy === 0) return;
    for (const pan of input.group) if (pan !== follow) pan({ dx, dy });
  });
  return {
    locally,
    destroy: () => {
      unsubscribe();
      input.group.delete(follow);
    },
  };
}
