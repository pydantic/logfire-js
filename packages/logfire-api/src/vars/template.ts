import { VariableRenderError } from './errors'
import { parseSerializedValue } from './json'
import type { LiteralTexts } from './literalText'
import { createTemplateContext, RenderBudget, renderTemplate, TemplateEngineError } from './templateEngine'
import type { RenderOptions } from './templateEngine'

export function renderSerializedTemplate(serializedValue: string, inputs: Record<string, unknown> = {}, literals?: LiteralTexts): string {
  let value: unknown
  try {
    value = parseSerializedValue(serializedValue)
  } catch (error) {
    throw new VariableRenderError(`Failed to parse serialized template value: ${formatError(error)}`)
  }

  try {
    const budget = new RenderBudget()
    const rendered = JSON.stringify(
      renderTemplateValue(value, createTemplateContext(inputs, budget), { budget, ...(literals === undefined ? {} : { literals }) })
    )
    return literals === undefined ? rendered : literals.restore(rendered, budget)
  } catch (error) {
    if (error instanceof VariableRenderError) {
      throw error
    }
    throw new VariableRenderError(
      `Failed to render template: ${error instanceof TemplateEngineError ? error.message : 'Template inputs could not be read'}`
    )
  }
}

function renderTemplateValue(value: unknown, context: unknown, options: RenderOptions): unknown {
  if (typeof value === 'string') {
    if (!value.includes('{{')) {
      return value
    }
    return renderTemplate(value, context, options)
  }
  if (Array.isArray(value)) {
    return value.map((item) => renderTemplateValue(item, context, options))
  }
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renderTemplateValue(item, context, options)]))
  }
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
