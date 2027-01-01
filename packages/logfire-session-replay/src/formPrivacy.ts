const LABEL_TYPES = new Set(['button', 'reset', 'submit'])
const CHOICE_ROLES = ['radio', 'checkbox', 'switch', 'option', 'menuitemcheckbox', 'menuitemradio']
const CHOICE_SELECTOR = [
  'select',
  'option',
  'input[type="radio"]',
  'input[type="checkbox"]',
  ...CHOICE_ROLES.map((role) => '[role~="' + role + '" i]'),
].join(',')
const STATE_FLAGS = new Set(['aria-selected', 'data-selected', 'data-state', 'data-headlessui-state'])
const ALWAYS_PRIVATE = new Set(['checked', 'aria-checked', 'data-checked', 'selected'])

// FAST components reflect the typed text to current-value, and Vue custom elements the `v-model` value to model-value.
export const FORM_VALUE_ATTRIBUTES: ReadonlySet<string> = new Set(['value', 'current-value', 'model-value', 'modelvalue'])

export interface FormElement {
  tagName: string
  getAttribute: (name: string) => string | undefined
  findNode: () => Element | undefined
}

export function isChoiceControl(node: Node | undefined): boolean {
  if (node?.nodeType !== 1) {
    return false
  }
  const element = node as Element
  return element.closest(CHOICE_SELECTOR) !== null || element.closest('label')?.control?.matches(CHOICE_SELECTOR) === true
}

export function maskFormValue(element: FormElement, maskInputs: boolean, maskText: boolean): boolean {
  const { tagName } = element
  // A mutation can omit type. Only expose a label if the mirror still
  // identifies its control, since unknown values could be ordinary inputs.
  if (tagName === '') {
    return maskInputs || maskText
  }
  const isField = tagName === 'textarea' || tagName === 'select' || tagName === 'option'
  // The value of a button is its label, also on a custom element that declares a button type.
  if (!isField && (tagName === 'button' || LABEL_TYPES.has(element.getAttribute('type')?.toLowerCase() ?? ''))) {
    return maskText
  }
  // Component libraries copy what the user types to the host element.
  // rrweb records names with a dot or a non-ASCII letter as div.
  const name = tagName === 'div' ? (element.findNode()?.localName ?? tagName) : tagName
  return maskInputs && (tagName === 'input' || isField || name.includes('-'))
}

export function omitChoiceState(name: string, value: unknown, element: FormElement, parents?: WeakMap<Element, boolean>): boolean {
  if (ALWAYS_PRIVATE.has(name)) {
    return true
  }
  if (!STATE_FLAGS.has(name)) {
    return false
  }
  if (element.tagName === '') {
    return !(name === 'data-state' && (value === 'open' || value === 'closed'))
  }
  if (element.tagName === 'select' || element.tagName === 'option' || element.getAttribute('aria-checked') !== undefined) {
    return true
  }
  const type = element.getAttribute('type')?.toLowerCase()
  if (element.tagName === 'input' && (type === 'radio' || type === 'checkbox')) {
    return true
  }
  if (
    element
      .getAttribute('role')
      ?.toLowerCase()
      .split(/\s+/u)
      .some((role) => CHOICE_ROLES.includes(role)) === true
  ) {
    return true
  }
  if (typeof value === 'string' && /\b(?:checked|unchecked|indeterminate)\b/iu.test(value)) {
    return true
  }
  // A label and its descendants can repeat the control state, while e.g.
  // dialog state removals must still reach playback.
  const node = element.findNode()
  const parent = node?.parentElement
  if (!node || !parent || !parents || node.localName === 'label') {
    return isChoiceControl(node)
  }
  // The live control may already differ from the serialized attributes.
  if (node.matches(CHOICE_SELECTOR)) {
    return true
  }
  let choice = parents.get(parent)
  if (choice === undefined) {
    choice = isChoiceControl(parent)
    parents.set(parent, choice)
  }
  return choice
}
