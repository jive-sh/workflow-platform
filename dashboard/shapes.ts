// What each BPMN element is drawn as in the activity-diagram look, and its size. Shared by the ELK layout (which sizes
// the boxes) and the renderer (which draws them), so the two never disagree.

export type NodeKind = 'event' | 'decision' | 'merge' | 'step';

export interface NodeShape {
  readonly kind: NodeKind;
  readonly width: number;
  readonly height: number;
  /** The width of the name drawn beside the shape (events and decisions), or null when it has none or it is inside. */
  readonly labelBeside: number | null;
}

interface ShapeSource {
  readonly $type: string;
  readonly name?: string;
  readonly incoming?: ReadonlyArray<unknown>;
  readonly outgoing?: ReadonlyArray<unknown>;
  readonly loopCharacteristics?: unknown;
}

/** An estimate of Arial's width, enough to size boxes: ELK needs sizes before any page measures text. */
export const textWidth = (text: string, fontSize = 12): number => Math.ceil(text.length * fontSize * 0.56);

/** A gateway where branches rejoin: several lines in, one out. It asks no question, so it is a plain diamond with no label. */
export const isMerge = (element: ShapeSource): boolean =>
  element.$type === 'bpmn:ExclusiveGateway' && (element.incoming?.length ?? 0) > 1 && (element.outgoing?.length ?? 0) === 1;

export const nodeShape = (element: ShapeSource): NodeShape => {
  const name = element.name ?? '';
  if (element.$type.endsWith('Event'))
    return { kind: 'event', width: 30, height: 30, labelBeside: name === '' ? null : textWidth(name) };
  if (element.$type === 'bpmn:ExclusiveGateway')
    return isMerge(element)
      ? { kind: 'merge', width: 26, height: 26, labelBeside: null }
      : { kind: 'decision', width: 34, height: 34, labelBeside: name === '' ? null : textWidth(name) };
  const tall = element.$type === 'bpmn:CallActivity' || element.loopCharacteristics !== undefined;
  return { kind: 'step', width: Math.max(120, textWidth(name) + 56), height: tall ? 62 : 48, labelBeside: null };
};
