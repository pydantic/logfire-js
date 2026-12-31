/**
 * Tests a value against a pattern in time proportional to the length of the value. `RegExp` backtracks, so an
 * ordinary pattern with several `.*` can take seconds for a few hundred characters. A condition only needs to
 * know whether there is a match, so every alternative can be followed at once instead.
 */
type State =
  | { atom: Atom; kind: 'atom'; next: number }
  | { condition: Assertion; kind: 'assertion'; next: number }
  | { kind: 'match' }
  | { kind: 'split'; targets: number[] }

type Assertion = '$' | '\\B' | '\\b' | '^'

interface Atom {
  matches(character: string): boolean
}

type Node =
  | { atom: Atom; kind: 'atom' }
  | { condition: Assertion; kind: 'assertion' }
  | { items: Node[]; kind: 'sequence' }
  | { kind: 'alternatives'; options: Node[] }
  | { item: Node; kind: 'repeat'; max: number; min: number }

const MAX_STATES = 100_000
/** A longer value goes to `RegExp`, because `buildRepeat` relies on this limit. */
export const MAX_VALUE_LENGTH = 512

class UnsupportedPatternError extends Error {}

export type PatternTest = (value: string) => boolean

export function compilePattern(source: string): PatternTest {
  // Also the only validation: the parser below expects a pattern that `RegExp` accepts.
  const native = new RegExp(source, 'u')
  try {
    const states = buildStates(new Parser(source).parse())
    return (value) => (value.length > MAX_VALUE_LENGTH ? native.test(value) : runStates(states, value))
  } catch (error) {
    // A stack overflow means that the groups are nested too deeply for the parser.
    if (error instanceof UnsupportedPatternError || error instanceof RangeError) {
      return (value) => native.test(value)
    }
    throw error
  }
}

class Parser {
  private readonly atoms = new Map<string, Atom>()
  private position = 0
  private readonly source: string

  constructor(source: string) {
    this.source = source
  }

  parse(): Node {
    return this.parseAlternatives()
  }

  private parseAlternatives(): Node {
    const options = [this.parseSequence()]
    while (this.take('|')) {
      options.push(this.parseSequence())
    }
    return options.length === 1 ? (options[0] as Node) : { kind: 'alternatives', options }
  }

  private parseSequence(): Node {
    const items: Node[] = []
    while (this.position < this.source.length && !this.peek('|') && !this.peek(')')) {
      items.push(this.parseRepeat(this.parseTerm()))
    }
    return { items, kind: 'sequence' }
  }

  private parseTerm(): Node {
    for (const condition of ['^', '$', '\\b', '\\B'] as const) {
      if (this.take(condition)) {
        return { condition, kind: 'assertion' }
      }
    }
    if (this.take('(')) {
      // A named group starts like a look-behind, but a name cannot start with `=` or `!`.
      // Modifier groups are left to `RegExp`: engines still differ in what follows `(?i:...)`.
      if (this.takeMatch(/\?:|\?<[^=!][^>]*>/uy) === undefined && this.peek('?')) {
        throw new UnsupportedPatternError()
      }
      const group = this.parseAlternatives()
      this.position += 1
      return group
    }
    if (this.takeMatch(/\\[1-9k]/uy) !== undefined) {
      throw new UnsupportedPatternError()
    }
    const text = this.takeMatch(
      /\[(?:[^\]\\]|\\.)*\]|\\[pP]\{[^}]*\}|\\u\{[^}]*\}|\\u[dD][89abAB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}|\\u[\da-fA-F]{4}|\\x[\da-fA-F]{2}|\\c[a-zA-Z]|\\.|[^\\]/suy
    )
    if (text === undefined) {
      throw new UnsupportedPatternError()
    }
    return { atom: this.atom(text), kind: 'atom' }
  }

  private parseRepeat(item: Node): Node {
    const quantifier = this.takeMatch(/[*+?]|\{\d+(?:,\d*)?\}/uy)
    if (quantifier === undefined) {
      return item
    }
    // Lazy matching finds the same matches, in another order.
    this.take('?')
    if (quantifier === '*' || quantifier === '+' || quantifier === '?') {
      return { item, kind: 'repeat', max: quantifier === '?' ? 1 : Infinity, min: quantifier === '+' ? 1 : 0 }
    }
    const [min = '', max] = quantifier.slice(1, -1).split(',')
    return { item, kind: 'repeat', max: max === undefined ? Number(min) : max === '' ? Infinity : Number(max), min: Number(min) }
  }

  private atom(text: string): Atom {
    let atom = this.atoms.get(text)
    if (atom === undefined) {
      const expression = new RegExp(`^${text}$`, 'u')
      const isLiteral = !/^[.[\\]/u.test(text)
      let last: { character: string; result: boolean } | undefined
      atom = {
        matches(character) {
          if (isLiteral) {
            return character === text
          }
          // The copies of a repeated atom all test the same character.
          if (last?.character !== character) {
            last = { character, result: expression.test(character) }
          }
          return last.result
        },
      }
      this.atoms.set(text, atom)
    }
    return atom
  }

  private peek(text: string): boolean {
    return this.source.startsWith(text, this.position)
  }

  private take(text: string): boolean {
    const found = this.peek(text)
    if (found) {
      this.position += text.length
    }
    return found
  }

  private takeMatch(expression: RegExp): string | undefined {
    expression.lastIndex = this.position
    const text = expression.exec(this.source)?.[0]
    this.position += text?.length ?? 0
    return text
  }
}

/** States are added from the end of the pattern to its start, so the first state to run is the last one. */
function buildStates(root: Node): State[] {
  const states: State[] = [{ kind: 'match' }]

  const add = (state: State): number => {
    if (states.length >= MAX_STATES) {
      throw new UnsupportedPatternError()
    }
    return states.push(state) - 1
  }

  let builds = 0
  const build = (node: Node, next: number): number => {
    builds += 1
    // A repeated empty group adds no state, so it needs its own limit.
    if (builds > 4 * MAX_STATES) {
      throw new UnsupportedPatternError()
    }
    if (node.kind === 'alternatives') {
      return add({ kind: 'split', targets: node.options.map((option) => build(option, next)) })
    }
    if (node.kind === 'repeat') {
      return buildRepeat(node, next)
    }
    if (node.kind === 'sequence') {
      return node.items.reduceRight((following, item) => build(item, following), next)
    }
    return add({ ...node, next })
  }

  const buildRepeat = ({ item, max, min }: Extract<Node, { kind: 'repeat' }>, next: number): number => {
    let start = next
    // Each repeat that matters consumes a character, so a value is too short to reach this maximum.
    if (max >= MAX_VALUE_LENGTH && max > min) {
      const targets = [next]
      start = add({ kind: 'split', targets })
      targets.push(build(item, start))
    } else {
      for (let count = min; count < max; count++) {
        start = add({ kind: 'split', targets: [next, build(item, start)] })
      }
    }
    for (let count = 0; count < min; count++) {
      start = build(item, start)
    }
    return start
  }

  const start = build(root, 0)
  states.push({ kind: 'split', targets: [start] })
  return states
}

function runStates(states: State[], value: string): boolean {
  const characters = Array.from(value)
  const visited = new Int32Array(states.length).fill(-1)
  let current: Extract<State, { kind: 'atom' }>[] = []
  let isAfterWord = false

  for (let position = 0; position <= characters.length; position++) {
    // A match can start at every position.
    const pending = [states.length - 1]
    const previous = characters[position - 1]
    if (previous !== undefined) {
      for (const state of current) {
        if (state.atom.matches(previous)) {
          pending.push(state.next)
        }
      }
    }
    current = []
    const isBeforeWord = isWord(characters[position])
    const isBoundary = isAfterWord !== isBeforeWord
    isAfterWord = isBeforeWord
    for (let index = pending.pop(); index !== undefined; index = pending.pop()) {
      if (visited[index] === position) {
        continue
      }
      visited[index] = position
      const state = states[index] as State
      if (state.kind === 'match') {
        return true
      }
      if (state.kind === 'atom') {
        current.push(state)
      } else if (state.kind === 'split') {
        pending.push(...state.targets)
      } else if (holds(state.condition, position, characters.length, isBoundary)) {
        pending.push(state.next)
      }
    }
  }
  return false
}

function holds(condition: Assertion, position: number, length: number, isBoundary: boolean): boolean {
  if (condition === '^') {
    return position === 0
  }
  if (condition === '$') {
    return position === length
  }
  return isBoundary === (condition === '\\b')
}

function isWord(character: string | undefined): boolean {
  return character !== undefined && /^\w$/u.test(character)
}
