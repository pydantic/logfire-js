import Handlebars from 'handlebars'

import type { LiteralTexts } from './literalText'

export interface RenderOptions {
  budget?: RenderBudget
  literals?: LiteralTexts
  strict?: boolean
}

const MAX_OUTPUT_LENGTH = 10_000_000
const MAX_LOOP_ITERATIONS = 1_000_000
const MAX_REFERENCE_LOOKUPS = 10_000
const MAX_CONTEXT_DEPTH = 100
const MAX_CONTEXT_NODES = 1_000_000

const UNSUPPORTED_SYNTAX_MESSAGE = 'Variable templates do not support partials or decorators'

// The documented template language. A node type that a later Handlebars version adds is not part of it.
const SUPPORTED_NODE_TYPES: ReadonlySet<string> = new Set([
  'BlockStatement',
  'BooleanLiteral',
  'CommentStatement',
  'ContentStatement',
  'Hash',
  'HashPair',
  'MustacheStatement',
  'NullLiteral',
  'NumberLiteral',
  'PathExpression',
  'Program',
  'StringLiteral',
  'SubExpression',
  'UndefinedLiteral',
])

/** An error whose message describes the problem without quoting the template or the values. */
export class TemplateEngineError extends Error {
  override name: string = 'TemplateEngineError'
}

/**
 * Limits the work of one composition or one render of a value. Loops, repeated placeholders and
 * chained references each multiply the output, so all strings and references draw on one budget.
 */
export class RenderBudget {
  private characters = MAX_OUTPUT_LENGTH
  private error: TemplateEngineError | undefined
  private iterations = MAX_LOOP_ITERATIONS
  private lookups = MAX_REFERENCE_LOOKUPS
  private nodes = MAX_CONTEXT_NODES

  /** References resolve concurrently, so work that was already waiting must stop too. */
  assertNotExceeded(): void {
    if (this.error !== undefined) {
      throw this.error
    }
  }

  isExceeded(): boolean {
    return this.error !== undefined
  }

  /** Charges for the text that `produce` returns, without the parts that charged for themselves. */
  spendOutput(produce: () => string): string {
    const before = this.characters
    const output = produce()
    this.spendCharacters(Math.max(0, output.length - (before - this.characters)))
    return output
  }

  spendCharacters(length: number): void {
    this.characters -= length
    if (this.characters < 0) {
      this.fail(`Template output exceeded ${String(MAX_OUTPUT_LENGTH)} characters`)
    }
  }

  spendIterations(count: number): void {
    this.iterations -= count
    if (this.iterations < 0) {
      this.fail(`Template exceeded ${String(MAX_LOOP_ITERATIONS)} loop iterations`)
    }
  }

  spendLookup(): void {
    this.lookups -= 1
    if (this.lookups < 0) {
      this.fail(`Variable composition exceeded ${String(MAX_REFERENCE_LOOKUPS)} references`)
    }
  }

  spendNode(): void {
    this.nodes -= 1
    if (this.nodes < 0) {
      this.fail(`Template inputs or referenced values exceeded ${String(MAX_CONTEXT_NODES)} items`)
    }
  }

  private fail(message: string): never {
    this.error ??= new TemplateEngineError(message)
    throw this.error
  }
}

interface ActiveRender {
  budget: RenderBudget
  literals: LiteralTexts | undefined
}

// Rendering is synchronous, so module state can reach these from helpers and values. A function in the
// template inputs can start another render, so each render puts the previous state back.
let active: ActiveRender = { budget: new RenderBudget(), literals: undefined }

/** Text that Handlebars inserts without HTML escaping. */
class ContextText extends Handlebars.SafeString {
  override toString(): string {
    // Handlebars keeps the text here. A property of our own would be one more item for `each`.
    const { string: text } = this as unknown as { string: string }
    active.budget.spendCharacters(text.length)
    return text
  }

  override toHTML(): string {
    return this.toString()
  }
}

class ContextList extends Array<unknown> {
  override toString(): string {
    // Nested lists repeat this work for every use, also when they produce no text.
    active.budget.spendIterations(this.length)
    return active.budget.spendOutput(() => this.join())
  }
}

// The keys of these objects are data, like their strings. Keys of other objects are template text.
const literalRecords = new WeakSet()

/**
 * Copies a value for rendering. Handlebars turns an array into text by joining it at every level,
 * so depth multiplies the cost, and a shared reference is expanded once per use. With `literals`,
 * every string of the value is data. Its keys stay readable for paths and lookups.
 */
export function createTemplateContext(root: unknown, budget: RenderBudget, literals?: LiteralTexts): unknown {
  const convert = (value: unknown, depth: number): unknown => {
    budget.spendNode()
    if (depth > MAX_CONTEXT_DEPTH) {
      throw new TemplateEngineError(`Template inputs or referenced values nest deeper than ${String(MAX_CONTEXT_DEPTH)} levels`)
    }
    if (typeof value === 'string') {
      return new ContextText(literals === undefined ? value : literals.protectText(value))
    }
    if (Array.isArray(value)) {
      const list = new ContextList()
      for (const item of value) {
        list.push(convert(item, depth + 1))
      }
      return list
    }
    if (typeof value === 'object' && value !== null) {
      const record = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, convert(item, depth + 1)]))
      if (literals !== undefined) {
        literalRecords.add(record)
      }
      return record
    }
    return value
  }
  return convert(root, 0)
}

const environment = createEnvironment()

/** Parses a template and rejects syntax that variable templates do not support. */
export function parseTemplate(template: string): hbs.AST.Program {
  let program: hbs.AST.Program
  try {
    program = environment.parseWithoutProcessing(template)
  } catch (error) {
    throw toTemplateEngineError(error)
  }
  assertSupportedSyntax(program)
  return program
}

export function renderTemplate(template: string, context: unknown, options: RenderOptions = {}): string {
  const budget = options.budget ?? new RenderBudget()
  budget.assertNotExceeded()
  // Compile the checked syntax tree and not the text, so the two can never disagree.
  const program = parseTemplate(template)
  const previous = active
  active = { budget, literals: options.literals }
  try {
    const render = environment.compile(program, {
      // `log` is not available, and without this an input with that name would not be readable.
      knownHelpers: { log: false } as unknown as KnownHelpers,
      strict: options.strict === true,
    })
    return budget.spendOutput(() => render(context))
  } catch (error) {
    throw toTemplateEngineError(error)
  } finally {
    active = previous
  }
}

/**
 * Variable templates get their own Handlebars instance. On the shared one they could call the
 * application's helpers and replace its partials.
 */
function createEnvironment(): typeof Handlebars {
  const instance = Handlebars.create()
  instance.unregisterDecorator('inline')
  instance.unregisterHelper('log')

  const each = instance.helpers['each'] as Handlebars.HelperDelegate
  // Array sections (`{{#items}}`) also end up in this helper.
  instance.registerHelper('each', function boundedEach(this: unknown, ...args: unknown[]): unknown {
    const options = args.at(-1) as Handlebars.HelperOptions
    if (args.length < 2) {
      return each.call(this, options)
    }
    const fn: Handlebars.TemplateDelegate = (context, runtimeOptions) => {
      active.budget.spendIterations(1)
      if (typeof args[0] === 'object' && args[0] !== null && literalRecords.has(args[0])) {
        protectLoopKey(runtimeOptions)
      }
      return active.budget.spendOutput(() => options.fn(context, runtimeOptions))
    }
    return each.call(this, args[0], { ...options, fn })
  })

  const lookup = instance.helpers['lookup'] as Handlebars.HelperDelegate
  instance.registerHelper('lookup', function lookupByText(this: unknown, table: unknown, key: unknown, options: unknown): unknown {
    const usesText = typeof key === 'string' || key instanceof ContextText
    return lookup.call(
      this,
      table,
      usesText && active.literals !== undefined ? active.literals.restoreText(String(key), active.budget) : key,
      options
    )
  })
  return instance
}

function protectLoopKey(runtimeOptions: Handlebars.RuntimeOptions | undefined): void {
  if (active.literals === undefined || runtimeOptions === undefined) {
    return
  }
  const { blockParams, data } = runtimeOptions as { blockParams?: unknown[]; data?: { key?: unknown } }
  if (data !== undefined && typeof data.key === 'string') {
    data.key = active.literals.protectText(data.key)
  }
  if (typeof blockParams?.[1] === 'string') {
    blockParams[1] = active.literals.protectText(blockParams[1])
  }
}

function assertSupportedSyntax(program: hbs.AST.Program): void {
  const pending: unknown[] = [program]
  while (pending.length > 0) {
    const node = pending.pop()
    if (typeof node !== 'object' || node === null) {
      continue
    }
    const type = (node as { type?: unknown }).type
    if (type !== undefined && !SUPPORTED_NODE_TYPES.has(type as string)) {
      throw new TemplateEngineError(UNSUPPORTED_SYNTAX_MESSAGE)
    }
    for (const child of Object.values(node)) {
      pending.push(child)
    }
  }
}

// Handlebars quotes the template in parse errors and the value in strict-mode errors. A position is
// enough to find the problem, and the message stays the same for every value.
function toTemplateEngineError(error: unknown): TemplateEngineError {
  if (error instanceof TemplateEngineError) {
    return error
  }
  const message = error instanceof Error ? error.message : ''
  const line = /^(?:Parse|Lexical) error on line (\d+)/u.exec(message)?.[1]
  if (line !== undefined) {
    const expected = /\n(Expecting (?:'[A-Z_]+', )*'[A-Z_]+', got '[A-Z_]+')$/u.exec(message)?.[1]
    return new TemplateEngineError(`Parse error on line ${line}${expected === undefined ? '' : `: ${expected}`}`)
  }
  const { column, lineNumber } = error as { column?: unknown; lineNumber?: unknown }
  if (typeof lineNumber === 'number' && typeof column === 'number') {
    return new TemplateEngineError(`Template error at line ${String(lineNumber)}, column ${String(column)}`)
  }
  return new TemplateEngineError('Template could not be evaluated')
}
