/**
 * Elements with a name or id are also properties of `document`, `window` and forms. The getters on
 * the platform prototypes do not depend on the names that a page uses.
 */
function readFrom(prototype: object | undefined, name: string, target: object): unknown {
  // The prototypes do not exist outside a browser, where nothing shadows a property either.
  return prototype === undefined ? Reflect.get(target, name) : Reflect.get(prototype, name, target)
}

function nodePrototype(): object | undefined {
  return typeof Node === 'undefined' ? undefined : Node.prototype
}

function elementPrototype(): object | undefined {
  return typeof Element === 'undefined' ? undefined : Element.prototype
}

export function getNodeType(node: Node): number {
  return readFrom(nodePrototype(), 'nodeType', node) as number
}

export function getNodeName(node: Node): string {
  return readFrom(nodePrototype(), 'nodeName', node) as string
}

export function getParentNode(node: Node): Node | null {
  return readFrom(nodePrototype(), 'parentNode', node) as Node | null
}

export function getElementId(element: Element): string {
  return readFrom(elementPrototype(), 'id', element) as string
}

export function getClassNames(element: Element): string[] {
  return Array.from((readFrom(elementPrototype(), 'classList', element) as DOMTokenList | undefined) ?? [])
}

function documentPrototype(): object | undefined {
  return typeof Document === 'undefined' ? undefined : Document.prototype
}

export function getVisibilityState(target: Document): DocumentVisibilityState {
  // An application test can define its own value, so only an element in its place is passed over.
  const value: unknown = target.visibilityState
  return (typeof value === 'string' ? value : readFrom(documentPrototype(), 'visibilityState', target)) as DocumentVisibilityState
}

export function getDocumentElement(target: Document): HTMLElement | null {
  return readFrom(documentPrototype(), 'documentElement', target) as HTMLElement | null
}

export function getSelectionOf(target: Document): Selection | null {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- `call` binds it to the target.
  const method = target.getSelection instanceof Function ? target.getSelection : Document.prototype.getSelection
  return method.call(target)
}

export function getDescendants(element: Element): NodeListOf<Element> {
  return Element.prototype.querySelectorAll.call(element, '*')
}

type Listener = (event: never) => void

function listenerMethod(target: EventTarget, name: 'addEventListener' | 'removeEventListener'): EventTarget['addEventListener'] {
  const method: unknown = target[name]
  return (method instanceof Function ? method : EventTarget.prototype[name]) as EventTarget['addEventListener']
}

export function addListener(
  target: EventTarget,
  type: string,
  listener: Listener,
  ...options: [(AddEventListenerOptions | boolean)?]
): void {
  listenerMethod(target, 'addEventListener').call(target, type, listener as EventListener, ...options)
}

export function removeListener(
  target: EventTarget,
  type: string,
  listener: Listener,
  ...options: [(EventListenerOptions | boolean)?]
): void {
  listenerMethod(target, 'removeEventListener').call(target, type, listener as EventListener, ...options)
}
