const handlers = ["onclick", "onkeydown", "onpointerenter", "onpointerleave", "onfocus", "onblur"] as const

type Adopt = (current: Element, next: Element) => void

/** Siblings that show the same thing before and after an update, even when an optional one appears between them. */
const identity = (node: Node) => node instanceof Element
  ? [node.tagName, node.classList[0], node.getAttribute("data-outcome"), node.getAttribute("data-icon")].join(" ")
  : node.nodeName

/** Bring an element up to date without replacing it, so focus, a press in progress and its image stay as they are. */
export function reconcile({ current, next, adopt }: { current: Element; next: Element; adopt?: Adopt }) {
  adopt?.(current, next)
  for (const { name } of Array.from(current.attributes)) if (!next.hasAttribute(name)) current.removeAttribute(name)
  for (const { name, value } of Array.from(next.attributes)) {
    if (current.getAttribute(name) !== value) current.setAttribute(name, value)
  }
  if (current instanceof HTMLElement && next instanceof HTMLElement) {
    for (const handler of handlers) (current[handler] as unknown) = next[handler]
  }
  reconcileChildren({ current, next, ...(adopt ? { adopt } : {}) })
}

export function reconcileChildren({ current, next, adopt }: { current: Element; next: Element; adopt?: Adopt }) {
  const existing = Map.groupBy(Array.from(current.childNodes), identity)
  const pairs = Array.from(next.childNodes, node => ({ node, match: existing.get(identity(node))?.shift() }))
  // Remove first, so the elements that stay keep their place in the document and their focus.
  for (const unmatched of existing.values()) for (const node of unmatched) node.remove()
  let cursor = current.firstChild
  for (const { node, match } of pairs) {
    const kept = match ?? node
    if (kept === cursor) cursor = cursor.nextSibling
    else current.insertBefore(kept, cursor)
    if (match instanceof Element) reconcile({ current: match, next: node as Element, ...(adopt ? { adopt } : {}) })
    else if (match && match.nodeValue !== node.nodeValue) match.nodeValue = node.nodeValue
  }
}
