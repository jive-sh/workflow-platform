// bpmn-moddle ships no types. These are the calls the layout makes: read a BPMN document, create diagram elements, write
// the document back.
declare module "bpmn-moddle" {
  export class BpmnModdle {
    fromXML(xml: string): Promise<{ readonly rootElement: unknown; readonly warnings: ReadonlyArray<unknown> }>
    toXML(element: unknown, options?: { readonly format?: boolean }): Promise<{ readonly xml: string }>
    create(type: string, attributes?: Readonly<Record<string, unknown>>): unknown
  }
}
