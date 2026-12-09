// Draws BPMN elements the way a UML activity diagram does, on top of bpmn-js's own renderer: a decision is a plain
// diamond with no X and its question as a label beside it, a merge is a plain diamond with no label, a step is a thin rounded box that keeps BPMN's
// own markers (gear, boxed plus, three bars), and an agent step shows its model resources in priority order. A line with a limit shows it under its
// name, and the arrow from an end state to the change event that resumes it is dashed, so it never reads as a line
// tasks travel.
import BaseRenderer from 'diagram-js/lib/draw/BaseRenderer';
import type EventBus from 'diagram-js/lib/core/EventBus';
import type { ConnectionLike, ShapeLike } from 'diagram-js/lib/core/Types';
import { getStrokeColor, getFillColor } from 'bpmn-js/lib/draw/BpmnRenderUtil';
import { append as svgAppend, attr as svgAttr, create as svgCreate } from 'tiny-svg';
import { flowLabelLines, isMerge } from './shapes';

/** A drawn element as diagram-js types it: its own fields (type, labelTarget, businessObject) are untyped there. */
type LookElement = ShapeLike;

interface RendererConfig {
  readonly defaultStrokeColor?: string;
  readonly defaultFillColor?: string;
  readonly defaultLabelColor?: string;
  readonly modelPriority?: (step: string) => ReadonlyArray<string> | undefined;
}

const STEP_TYPES = new Set(['bpmn:Task', 'bpmn:ServiceTask', 'bpmn:CallActivity', 'bpmn:UserTask', 'bpmn:ScriptTask']);

const isGateway = (element: LookElement): boolean => element['type'] === 'bpmn:ExclusiveGateway';

/** A line's label that says more than its name: the limit on the workflow line it leaves through. */
const isLimitedLineLabel = (label: LookElement): boolean =>
  label['type'] === 'label' && label['labelTarget']?.['type'] === 'bpmn:SequenceFlow' && label['labelTarget'].businessObject.$attrs?.['jive:times'] !== undefined;

interface TextRenderer {
  createText(text: string, options: Readonly<Record<string, unknown>>): SVGElement;
  getExternalStyle(): Readonly<Record<string, unknown>>;
}

/** A decision and a merge are both a plain diamond. */
const polygon = (element: LookElement): string => {
  const { width: w, height: h } = element;
  return `M ${w / 2} 0 L ${w} ${h / 2} L ${w / 2} ${h} L 0 ${h / 2} Z`;
};

/** Configured model resources, first choice at the front. The full order is available on hover and to screen readers. */
const drawModels = (parent: SVGElement, names: ReadonlyArray<string>, stroke: string, fill: string, width: number) => {
  if (names.length === 0) return;
  const group = svgCreate('g');
  const label = `Model priority: ${names.join(' → ')}`;
  svgAttr(group, { transform: 'translate(7, 3)', role: 'img', 'aria-label': label });
  const title = svgCreate('title');
  title.textContent = label;
  svgAppend(group, title);
  const stride = Math.min(12, (width - 32) / Math.max(1, names.length - 1));
  names.forEach((name, index) => {
    const x = index * stride;
    const icon = svgCreate('rect');
    svgAttr(icon, { x, y: 0, width: 15, height: 13, rx: 3, fill, stroke, 'stroke-width': 1 });
    const initial = svgCreate('text');
    svgAttr(initial, { x: x + 7.5, y: 10, fill: stroke, 'text-anchor': 'middle', 'font-size': 10, 'font-family': 'sans-serif' });
    initial.textContent = Array.from(name)[0]?.toUpperCase() ?? '';
    // Paint the first choice last, so the next card tucks under it on the right.
    const card = svgCreate('g');
    svgAppend(card, icon);
    svgAppend(card, initial);
    group.insertBefore(card, title.nextSibling);
  });
  svgAppend(parent, group);
};

class ActivityLookRenderer extends BaseRenderer {
  static $inject = ['eventBus', 'bpmnRenderer', 'textRenderer', 'config.bpmnRenderer'];

  private readonly bpmnRenderer: BaseRenderer;
  private readonly textRenderer: TextRenderer;
  private readonly config: RendererConfig;

  constructor(eventBus: EventBus, bpmnRenderer: BaseRenderer, textRenderer: TextRenderer, config: RendererConfig | undefined) {
    super(eventBus, 1500);
    this.bpmnRenderer = bpmnRenderer;
    this.textRenderer = textRenderer;
    this.config = config ?? {};
  }

  override canRender(element: LookElement): boolean {
    // A merge asks no question, so its BPMN label draws nothing; a decision's label is bpmn-js's own, beside it.
    if (element['labelTarget'] !== undefined) return isLimitedLineLabel(element) || (isGateway(element['labelTarget']) && isMerge(element['labelTarget'].businessObject));
    return isGateway(element) || STEP_TYPES.has(element['type']) || element['type'] === 'bpmn:Association';
  }

  override drawConnection(parent: SVGElement, connection: ConnectionLike): SVGElement {
    // The arrow from an end state to the change event that resumes it: dashed, with an open arrowhead at the event.
    const stroke = getStrokeColor(connection, this.config.defaultStrokeColor ?? '#181818');
    const points = connection.waypoints;
    const group = svgCreate('g');
    const line = svgCreate('polyline');
    svgAttr(line, { points: points.map((point) => `${point.x},${point.y}`).join(' '), fill: 'none', stroke, 'stroke-width': 1.5, 'stroke-dasharray': '6 4' });
    svgAppend(group, line);
    const tip = points[points.length - 1];
    const before = points[points.length - 2];
    if (tip !== undefined && before !== undefined) {
      const angle = Math.atan2(tip.y - before.y, tip.x - before.x);
      const wing = (side: number) => `${tip.x - 9 * Math.cos(angle + side * 0.45)},${tip.y - 9 * Math.sin(angle + side * 0.45)}`;
      const head = svgCreate('polyline');
      svgAttr(head, { points: `${wing(1)} ${tip.x},${tip.y} ${wing(-1)}`, fill: 'none', stroke, 'stroke-width': 1.5 });
      svgAppend(group, head);
    }
    svgAppend(parent, group);
    return group;
  }

  override getConnectionPath(connection: ConnectionLike): string {
    const points = connection.waypoints;
    return points.map((point, index) => `${index === 0 ? 'M' : 'L'} ${point.x} ${point.y}`).join(' ');
  }

  override drawShape(parent: SVGElement, element: LookElement): SVGElement {
    if (isLimitedLineLabel(element)) {
      // Drawn as bpmn-js draws an external label, with the limit as a second line under the name.
      const text = this.textRenderer.createText(flowLabelLines(element['labelTarget'].businessObject).join('\n'), {
        box: { width: element.width, height: element.height, x: element.width / 2 + element.x, y: element.height / 2 + element.y },
        style: { ...this.textRenderer.getExternalStyle(), fill: this.config.defaultLabelColor ?? this.config.defaultStrokeColor ?? '#181818' },
      });
      text.classList.add('djs-label');
      svgAppend(parent, text);
      return text;
    }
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
    const priority = this.config.modelPriority?.(element.businessObject.$attrs?.['jive:export']);
    if (priority !== undefined) drawModels(parent, priority, stroke, fill, element.width);
    return shape;
  }

  override getShapePath(element: LookElement): string {
    if (!isGateway(element)) return this.bpmnRenderer.getShapePath(element);
    return polygon(element).replace(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g, (_, x: string, y: string) => `${Number(x) + element.x} ${Number(y) + element.y}`);
  }
}

export const activityLookModule = { __init__: ['activityLookRenderer'], activityLookRenderer: ['type', ActivityLookRenderer] };
