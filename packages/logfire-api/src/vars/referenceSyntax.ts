import { createPlaceholderId } from './placeholder'
import { createTemplateContext, parseTemplate, RenderBudget, renderTemplate } from './templateEngine'
import type { RenderOptions } from './templateEngine'

export interface ReferenceSyntaxError {
  message: string
  type: 'parse_error'
}

export interface ReferencesAndErrors {
  errors: ReferenceSyntaxError[]
  references: string[]
}

export function renderOnce(template: string, context: Record<string, unknown>, options: { strict?: boolean } = {}): string {
  const budget = new RenderBudget()
  return renderReferences(template, createTemplateContext(context, budget), { ...options, budget })
}

/** `context` holds values from `createTemplateContext`. */
export function renderReferences(template: string, context: unknown, options: RenderOptions): string {
  const adapted = adaptCompositionTemplate(template)
  return adapted.restore(renderTemplate(adapted.template, context, options))
}

export function findReferencesAndErrorsInString(template: string): ReferencesAndErrors {
  const adapted = adaptCompositionTemplate(template)
  let ast: unknown
  try {
    ast = parseTemplate(adapted.template)
  } catch (error) {
    return {
      errors: [{ message: formatError(error), type: 'parse_error' }],
      references: [],
    }
  }

  const references = new Set<string>()
  collectReferencesFromAst(ast, references, 0)
  return { errors: [], references: [...references].sort() }
}

export function hasCompositionReferences(template: string): boolean {
  let index = 0
  while (index < template.length) {
    const next = template.indexOf('@{', index)
    if (next === -1) {
      return false
    }
    if (!isEscapedAt(template, next)) {
      return true
    }
    index = next + 2
  }
  return false
}

interface AdaptedTemplate {
  restore(value: string): string
  template: string
}

/** Block helpers that run their program body against a different context. */
export const CONTEXT_SHIFTING_HELPERS: ReadonlySet<string> = new Set(['each', 'with'])
const IGNORED_PATHS: ReadonlySet<string> = new Set(['', '.', 'else', 'this'])

const RUNTIME_DELIMITERS = ['{{{{', '}}}}', '{{{', '}}}', '{{', '}}'] as const
const PROTECTED_DELIMITERS = ['@{', ...RUNTIME_DELIMITERS] as const
type ProtectedDelimiter = (typeof PROTECTED_DELIMITERS)[number]

function adaptCompositionTemplate(template: string): AdaptedTemplate {
  const token = `LOGFIRE_REFERENCE_SYNTAX_TOKEN_${createPlaceholderId()}_`
  const placeholderFor = (delimiter: ProtectedDelimiter): string => `${token}${String(PROTECTED_DELIMITERS.indexOf(delimiter))}_`
  const chunks: string[] = []
  let literalStart = 0
  let index = 0
  const flushLiteral = (end: number): void => {
    chunks.push(template.slice(literalStart, end))
  }

  while (index < template.length) {
    if (template.startsWith('@{', index)) {
      if (isEscapedAt(template, index)) {
        // The escaping backslash is dropped.
        flushLiteral(index - 1)
        chunks.push(placeholderFor('@{'))
        index += 2
        literalStart = index
        continue
      }

      flushLiteral(index)
      const closeIndex = template.indexOf('}@', index + 2)
      if (closeIndex === -1) {
        chunks.push(`{{${template.slice(index + 2)}`)
        literalStart = template.length
        break
      }

      chunks.push(`{{${template.slice(index + 2, closeIndex)}}}`)
      index = closeIndex + 2
      literalStart = index
      continue
    }

    const runtimeDelimiter = readRuntimeDelimiter(template, index)
    if (runtimeDelimiter !== undefined) {
      flushLiteral(index)
      chunks.push(placeholderFor(runtimeDelimiter))
      index += runtimeDelimiter.length
      literalStart = index
      continue
    }

    index += 1
  }
  flushLiteral(template.length)

  return {
    restore: (value) =>
      value
        .split(token)
        .map((part, position) => (position === 0 ? part : `${PROTECTED_DELIMITERS[Number(part.charAt(0))] ?? ''}${part.slice(2)}`))
        .join(''),
    template: chunks.join(''),
  }
}

function readRuntimeDelimiter(value: string, index: number): ProtectedDelimiter | undefined {
  return RUNTIME_DELIMITERS.find((delimiter) => value.startsWith(delimiter, index))
}

function isEscapedAt(value: string, index: number): boolean {
  let backslashes = 0
  let cursor = index - 1
  while (cursor >= 0 && value[cursor] === '\\') {
    backslashes += 1
    cursor -= 1
  }
  return backslashes % 2 === 1
}

function collectReferencesFromAst(node: unknown, references: Set<string>, shiftedDepth: number): void {
  if (!isRecord(node)) {
    return
  }

  const type = node['type']
  if (type === 'Program') {
    collectProgramReferences(node, references, shiftedDepth)
    return
  }
  if (type === 'MustacheStatement') {
    collectStatementReferences(node, references, shiftedDepth)
    return
  }
  if (type === 'SubExpression') {
    collectCallReferences(node, references, shiftedDepth)
    return
  }
  if (type === 'BlockStatement') {
    collectBlockReferences(node, references, shiftedDepth)
  }
}

function collectProgramReferences(program: Record<string, unknown>, references: Set<string>, shiftedDepth: number): void {
  const body = program['body']
  if (!Array.isArray(body)) {
    return
  }
  for (const statement of body) {
    collectReferencesFromAst(statement, references, shiftedDepth)
  }
}

function collectStatementReferences(statement: Record<string, unknown>, references: Set<string>, shiftedDepth: number): void {
  const params = statement['params']
  if (Array.isArray(params) && params.length > 0) {
    collectCallReferences(statement, references, shiftedDepth)
    return
  }
  addPathReference(statement['path'], references, shiftedDepth)
  collectHashReferences(statement['hash'], references, shiftedDepth)
}

function collectCallReferences(call: Record<string, unknown>, references: Set<string>, shiftedDepth: number): void {
  const params = call['params']
  if (Array.isArray(params)) {
    for (const param of params) {
      collectExpressionReference(param, references, shiftedDepth)
    }
  }
  collectHashReferences(call['hash'], references, shiftedDepth)
}

function collectBlockReferences(block: Record<string, unknown>, references: Set<string>, shiftedDepth: number): void {
  collectCallReferences(block, references, shiftedDepth)

  const helperName = getPathOriginal(block['path'])
  const childShiftedDepth = helperName !== undefined && CONTEXT_SHIFTING_HELPERS.has(helperName) ? shiftedDepth + 1 : shiftedDepth
  collectReferencesFromAst(block['program'], references, childShiftedDepth)
  collectReferencesFromAst(block['inverse'], references, shiftedDepth)
}

function collectExpressionReference(expression: unknown, references: Set<string>, shiftedDepth: number): void {
  if (!isRecord(expression)) {
    return
  }
  if (expression['type'] === 'SubExpression') {
    collectCallReferences(expression, references, shiftedDepth)
    return
  }
  addPathReference(expression, references, shiftedDepth)
}

function collectHashReferences(hash: unknown, references: Set<string>, shiftedDepth: number): void {
  if (!isRecord(hash) || !Array.isArray(hash['pairs'])) {
    return
  }
  for (const pair of hash['pairs']) {
    if (isRecord(pair)) {
      collectExpressionReference(pair['value'], references, shiftedDepth)
    }
  }
}

function addPathReference(path: unknown, references: Set<string>, shiftedDepth: number): void {
  if (!isRecord(path) || path['type'] !== 'PathExpression') {
    return
  }
  if (path['data'] === true) {
    return
  }

  const original = path['original']
  if (typeof original !== 'string' || !shouldCollectPath(original)) {
    return
  }

  const depth = typeof path['depth'] === 'number' ? path['depth'] : 0
  if (depth < shiftedDepth) {
    return
  }

  const parts = path['parts']
  const name = Array.isArray(parts) && typeof parts[0] === 'string' ? parts[0] : undefined
  if (name === undefined || IGNORED_PATHS.has(name)) {
    return
  }
  references.add(name)
}

function getPathOriginal(path: unknown): string | undefined {
  if (!isRecord(path) || path['type'] !== 'PathExpression') {
    return undefined
  }
  return typeof path['original'] === 'string' ? path['original'] : undefined
}

function shouldCollectPath(path: string): boolean {
  return !IGNORED_PATHS.has(path) && !path.startsWith('@') && !path.startsWith('this.') && (!path.includes('/') || path.startsWith('../'))
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
