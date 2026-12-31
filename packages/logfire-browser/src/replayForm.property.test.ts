/**
 * @vitest-environment jsdom
 */
import * as fc from 'fast-check'
import { expect, it } from 'vite-plus/test'

import { isChoiceControl, maskFormValue, omitChoiceState } from '../../logfire-session-replay/src/formPrivacy'

it('keeps form decisions consistent after mutations that omit the control type', () => {
  const kind = fc.constantFrom('submit', 'button', 'reset', 'radio', 'checkbox', 'hidden', 'text', 'unknown')
  fc.assert(
    fc.property(fc.array(kind, { minLength: 1, maxLength: 6 }), fc.boolean(), fc.boolean(), (types, inputs, text) => {
      const node = document.createElement('input')
      for (const type of types) {
        node.setAttribute('type', type)
        const snapshot = { tagName: 'input', getAttribute: (key: string) => (key === 'type' ? type : undefined), findNode: () => undefined }
        const mutation = { tagName: 'input', getAttribute: (key: string) => node.getAttribute(key) ?? undefined, findNode: () => node }
        const label = ['button', 'submit', 'reset'].includes(type)
        const choice = ['radio', 'checkbox'].includes(type)
        expect(maskFormValue(snapshot, inputs, text)).toBe(label ? text : inputs)
        expect(maskFormValue(mutation, inputs, text)).toBe(maskFormValue(snapshot, inputs, text))
        expect(isChoiceControl(node)).toBe(choice)
        for (const value of ['true', 'false', '', null]) {
          expect(omitChoiceState('data-selected', value, snapshot)).toBe(choice)
          expect(omitChoiceState('data-selected', value, mutation)).toBe(choice)
        }
      }
    }),
    { numRuns: 300 }
  )
})
