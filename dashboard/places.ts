// Which of the platform's queues each line of a BPMN workflow diagram draws. The compiler turns the diagram into
// platform lines from an event or a step's end state to a step or an end state, passing through gateways: a merge
// diamond only joins lines, and a decision splits a step's end states by the names of its lines. So one drawn line can
// carry several platform lines (the line out of the merge in front of Decompile carries both the arriving functions
// and the ones that came back from Learn from blocked), and one platform line can be drawn as several lines.
//
// The platform lines come from the workflow's registered graph; each is found in the diagram by walking from its
// source element to its target element, taking at a decision only the line named by its end state.

/** The parts of @jive-sh/workflow-platform's graph this needs: its events, and its lines with their ids. */
export interface PlatformGraph {
  readonly events: ReadonlyArray<{ readonly id: string; readonly kind: string; readonly field?: string; readonly resumes?: string }>;
  readonly lines: ReadonlyArray<PlatformLine>;
}

export interface PlatformLine {
  readonly id: string;
  readonly from: { readonly event: string } | { readonly step: string; readonly endState: string } | { readonly end: string };
  readonly to: { readonly step: string } | { readonly end: string };
  /** At most `times` travels of the line per flow, then the step's `giveUp` end state instead. */
  readonly limit?: { readonly times: number; readonly giveUp: string };
}

/** A diagram element as bpmn-js's element registry holds it, with only what the walk reads. */
export interface DiagramShape {
  readonly id: string;
  readonly type: string;
  readonly businessObject: { readonly name?: string; readonly $attrs?: Readonly<Record<string, string>> };
  readonly outgoing?: ReadonlyArray<{ readonly id: string; readonly businessObject: { readonly name?: string }; readonly target: DiagramShape }>;
}

const attribute = (shape: DiagramShape, name: string): string | undefined => shape.businessObject.$attrs?.[`jive:${name}`];

const isGateway = (shape: DiagramShape) => shape.type === 'bpmn:ExclusiveGateway';

/**
 * The start event a platform event is drawn as: the one whose jive:kind matches, and for a change its jive:field and
 * jive:resumes, so two change events on one field that resume different end states are two circles.
 */
export const startEventOf = (shapes: ReadonlyArray<DiagramShape>, event: PlatformGraph['events'][number]): DiagramShape | undefined =>
  shapes.find(
    (shape) =>
      shape.type === 'bpmn:StartEvent' &&
      attribute(shape, 'kind') === event.kind &&
      (event.kind !== 'change' || (attribute(shape, 'field') === event.field && attribute(shape, 'resumes') === event.resumes)),
  );

/** The end event drawing the workflow end state `end`. */
export const endEventOf = (shapes: ReadonlyArray<DiagramShape>, end: string): DiagramShape | undefined =>
  shapes.find((shape) => shape.type === 'bpmn:EndEvent' && attribute(shape, 'end') === end);

/** The drawn lines from `start` to the element `isTarget` matches, through gateways; at a decision only the line named `endState`. */
const pathTo = (input: { readonly start: DiagramShape; readonly endState: string | undefined; readonly isTarget: (shape: DiagramShape) => boolean }): ReadonlyArray<string> | undefined => {
  const walk = (shape: DiagramShape, seen: ReadonlySet<string>): ReadonlyArray<string> | undefined => {
    for (const flow of shape.outgoing ?? []) {
      const deciding = isGateway(shape) && attribute(shape, 'ends') !== undefined;
      if (deciding && flow.businessObject.name !== input.endState) continue;
      if (input.isTarget(flow.target)) return [flow.id];
      if (isGateway(flow.target) && !seen.has(flow.target.id)) {
        const rest = walk(flow.target, new Set([...seen, flow.target.id]));
        if (rest !== undefined) return [flow.id, ...rest];
      }
    }
    return undefined;
  };
  return walk(input.start, new Set());
};

/**
 * For each drawn line (by its BPMN id), the platform lines it carries; `pathOf` gives each drawn platform line's drawn
 * lines in order, by its id, and `undrawn` lists the platform lines the diagram has no path for.
 */
export const platformLinesByFlow = (input: {
  readonly shapes: ReadonlyArray<DiagramShape>;
  readonly graph: PlatformGraph;
}): {
  readonly byFlow: ReadonlyMap<string, ReadonlyArray<PlatformLine>>;
  readonly pathOf: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly undrawn: ReadonlyArray<string>;
} => {
  const undrawn: Array<string> = [];
  const byFlow = new Map<string, Array<PlatformLine>>();
  const pathOf = new Map<string, ReadonlyArray<string>>();
  const stepShape = (step: string) => input.shapes.find((shape) => attribute(shape, 'export') === step && shape.type !== 'bpmn:Process');
  const endShape = (end: string) => endEventOf(input.shapes, end);
  for (const line of input.graph.lines) {
    const from = line.from;
    const start =
      'event' in from
        ? (() => {
            const event = input.graph.events.find((candidate) => candidate.id === from.event);
            return event === undefined ? undefined : startEventOf(input.shapes, event);
          })()
        : 'step' in from
          ? stepShape(from.step)
          : endShape(from.end);
    const to = line.to;
    const target = 'step' in to ? stepShape(to.step) : endShape(to.end);
    const path =
      start === undefined || target === undefined ? undefined : pathTo({ start, endState: 'step' in from ? from.endState : undefined, isTarget: (shape) => shape.id === target.id });
    if (path === undefined) undrawn.push(line.id);
    else pathOf.set(line.id, path);
    for (const flow of path ?? []) byFlow.set(flow, [...(byFlow.get(flow) ?? []), line]);
  }
  return { byFlow, pathOf, undrawn };
};
