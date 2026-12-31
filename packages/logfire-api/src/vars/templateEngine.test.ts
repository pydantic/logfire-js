import Handlebars from 'handlebars'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  configureVariables,
  defineTemplateVar,
  defineVar,
  findReferencesAndErrors,
  renderOnce,
  variablesClear,
  variablesValidate,
} from './index'
import type { VariablesConfig } from './index'

const provided = (name: string, value: unknown): VariablesConfig => ({
  variables: {
    [name]: {
      labels: { prod: { serialized_value: JSON.stringify(value), version: 1 } },
      name,
      overrides: [],
      rollout: { labels: { prod: 1 } },
    },
  },
})

const UNSUPPORTED = [
  ['partial', '{{> shared}}'],
  ['dynamic partial', '{{> (lookup . "name")}}'],
  ['partial block', '{{#> shared}}x{{/shared}}'],
  ['inline partial', '{{#*inline "a"}}x{{/inline}}'],
  ['decorator', '{{* shared}}'],
  ['partial nested in a block', '{{#if true}}{{#each items}}{{else}}{{> shared}}{{/each}}{{/if}}'],
] as const

describe('variable template language', () => {
  beforeEach(() => {
    variablesClear()
    configureVariables(false)
    Handlebars.registerPartial('shared', 'APPLICATION PARTIAL')
    Handlebars.registerHelper('shared', () => 'APPLICATION HELPER')
    Handlebars.registerDecorator('shared', (program: unknown) => program)
  })

  afterEach(() => {
    Handlebars.unregisterPartial('shared')
    Handlebars.unregisterHelper('shared')
    Handlebars.unregisterDecorator('shared')
    variablesClear()
    configureVariables(false)
  })

  it.each(UNSUPPORTED)('rejects a %s in runtime templates', async (_name, template) => {
    configureVariables({ config: provided('prompt', template), instrument: false })
    const resolved = await defineTemplateVar<string>('prompt', { default: 'fallback' }).get({ items: [], name: 'shared' })

    expect(resolved).toMatchObject({ reason: 'other_error', value: 'fallback' })
    expect((resolved.exception as Error).message).toBe(
      'Failed to render template: Variable templates do not support partials or decorators'
    )
  })

  it.each(UNSUPPORTED)('rejects a %s in composition templates', (_name, template) => {
    const composition = template.replaceAll('{{', '@{').replaceAll('}}', '}@')

    expect(() => renderOnce(composition, { items: [], name: 'shared' })).toThrow('Variable templates do not support partials or decorators')
    expect(findReferencesAndErrors(composition)).toEqual({
      errors: [{ message: 'Variable templates do not support partials or decorators', type: 'parse_error' }],
      references: [],
    })
  })

  it('does not use helpers from the shared Handlebars instance', () => {
    expect(() => renderOnce('@{shared 1}@', {})).toThrow('Template could not be evaluated')
    expect(renderOnce('@{shared}@', { shared: 'variable value' })).toBe('variable value')
  })

  it('reports unsupported constructs through variablesValidate()', async () => {
    configureVariables({ config: provided('prompt', '@{> shared}@'), instrument: false })

    const report = await variablesValidate([defineVar('prompt', { default: 'fallback' })])

    expect(report.referenceErrors).toEqual([
      "Variable 'prompt' has invalid reference syntax in 'prompt:prod': Variable templates do not support partials or decorators",
    ])
  })
})
