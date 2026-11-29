// Draws BPMN elements the way a UML activity diagram does, on top of bpmn-js's own renderer: a decision is a plain
// diamond with no X and its question as a label beside it, a merge is a plain diamond with no label, a step is a thin rounded box that keeps BPMN's
// own markers (gear, boxed plus, three bars), and an agent step gets a robot.
import BaseRenderer from 'diagram-js/lib/draw/BaseRenderer';
import type EventBus from 'diagram-js/lib/core/EventBus';
import type { ShapeLike } from 'diagram-js/lib/core/Types';
import { getStrokeColor, getFillColor } from 'bpmn-js/lib/draw/BpmnRenderUtil';
import { append as svgAppend, attr as svgAttr, create as svgCreate } from 'tiny-svg';
import { isMerge } from './shapes';

/** A drawn element as diagram-js types it: its own fields (type, labelTarget, businessObject) are untyped there. */
type LookElement = ShapeLike;

interface RendererConfig {
  readonly defaultStrokeColor?: string;
  readonly defaultFillColor?: string;
  readonly defaultLabelColor?: string;
}

const STEP_TYPES = new Set(['bpmn:Task', 'bpmn:ServiceTask', 'bpmn:CallActivity', 'bpmn:UserTask', 'bpmn:ScriptTask']);

const isGateway = (element: LookElement): boolean => element['type'] === 'bpmn:ExclusiveGateway';

/** A decision and a merge are both a plain diamond. */
const polygon = (element: LookElement): string => {
  const { width: w, height: h } = element;
  return `M ${w / 2} 0 L ${w} ${h / 2} L ${w / 2} ${h} L 0 ${h / 2} Z`;
};

/** A robot head in a step's upper-left corner, where BPMN puts a task type's marker. */
export const drawRobot = (parent: SVGElement, stroke: string) => {
  const robot = svgCreate('g');
  svgAttr(robot, { transform: 'translate(7, 6)', fill: 'none', stroke, 'stroke-width': 1.5 });
  const parts: ReadonlyArray<{ readonly tag: string; readonly attrs: Readonly<Record<string, string | number>> }> = [
    { tag: 'rect', attrs: { x: 1, y: 5, width: 14, height: 10, rx: 3 } },
    { tag: 'line', attrs: { x1: 8, y1: 5, x2: 8, y2: 2 } },
    { tag: 'circle', attrs: { cx: 8, cy: 1.5, r: 1.2 } },
    { tag: 'circle', attrs: { cx: 5, cy: 10, r: 1.3, fill: stroke } },
    { tag: 'circle', attrs: { cx: 11, cy: 10, r: 1.3, fill: stroke } },
  ];
  for (const part of parts) {
    const node = svgCreate(part.tag);
    svgAttr(node, part.attrs);
    svgAppend(robot, node);
  }
  svgAppend(parent, robot);
};

class ActivityLookRenderer extends BaseRenderer {
  static $inject = ['eventBus', 'bpmnRenderer', 'config.bpmnRenderer'];

  private readonly bpmnRenderer: BaseRenderer;
  private readonly config: RendererConfig;

  constructor(eventBus: EventBus, bpmnRenderer: BaseRenderer, config: RendererConfig | undefined) {
    super(eventBus, 1500);
    this.bpmnRenderer = bpmnRenderer;
    this.config = config ?? {};
  }

  override canRender(element: LookElement): boolean {
    // A merge asks no question, so its BPMN label draws nothing; a decision's label is bpmn-js's own, beside it.
    if (element['labelTarget'] !== undefined) return isGateway(element['labelTarget']) && isMerge(element['labelTarget'].businessObject);
    return isGateway(element) || STEP_TYPES.has(element['type']);
  }

  override drawShape(parent: SVGElement, element: LookElement): SVGElement {
    if (element['labelTarget'] !== undefined) {
      const nothing = svgCreate('g');
      svgAppend(parent, nothing);
      return nothing;
    }
    const stroke = getStrokeColor(element, this.config.defaultStrokeColor ?? '#181818');
    const fill = getFillColor(element, this.config.defaultFillColor ?? '#f1f1f1');
    if (isGateway(element)) {
      const shape = svgCreate('path');
      svgAttr(shape, { d: polygon(element), fill, stroke, 'stroke-width': 1.5, 'stroke-linejoin': 'round' });
      svgAppend(parent, shape);
      return shape;
    }
    const shape = this.bpmnRenderer.drawShape(parent, element) as SVGElement;
    svgAttr(shape, { rx: 12, ry: 12, 'stroke-width': 1.5 });
    if (element.businessObject.$attrs?.['jive:kind'] === 'agent') drawRobot(parent, stroke);
    return shape;
  }

  override getShapePath(element: LookElement): string {
    if (!isGateway(element)) return this.bpmnRenderer.getShapePath(element);
    return polygon(element).replace(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g, (_, x: string, y: string) => `${Number(x) + element.x} ${Number(y) + element.y}`);
  }
}

export const activityLookModule = { __init__: ['activityLookRenderer'], activityLookRenderer: ['type', ActivityLookRenderer] };
