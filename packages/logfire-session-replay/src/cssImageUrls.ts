// The browser puts the value of these functions in their place, so a string in one of them is an
// argument of the function around them.
const SUBSTITUTION_FUNCTIONS = new Set(['attr', 'env', 'first-valid', 'if', 'inherit', 'random-item', 'toggle', 'var'])
// Functions whose strings are never image URLs. A string in any other function can be one, as in
// `image-set()`, so it is masked.
const TEXT_FUNCTIONS = new Set([
  '-moz-any',
  '-webkit-any',
  'counter',
  'counters',
  'cue',
  'dir',
  'format',
  'has',
  'host',
  'host-context',
  'is',
  'lang',
  'layer',
  'leader',
  'local',
  'matches',
  'media',
  'not',
  'nth-child',
  'nth-last-child',
  'part',
  'path',
  'selector',
  'slotted',
  'string',
  'style',
  'supports',
  'symbols',
  'tech',
  'type',
  'where',
])
// These descriptors of `@property` and `@function` hold a value that `var()` or a call can turn into
// an image URL, as a custom property does.
const VALUE_DESCRIPTORS = new Set(['initial-value', 'result'])
// Text that names a resource: an absolute URL, a path, or a value with a query or an image file
// extension. A bare `/` or `https://` names none.
const URL_LIKE_PATTERN =
  /:\/{2,3}[^\s/]|^(?:https?|blob|file):[/\\]*[^\s/\\]|^\.{0,2}[/\\]+[^\s/\\]|\?[^\s=?]*=|\.(?:apng|avif|bmp|gif|ico|jfif|jpe?g|png|svg|webp)(?:[#?'")\s]|$)|url\s*\(\s*[^\s)]|image-set\s*\(|src\s*[=(]\s*[^\s)]/iu
// A relative path without an extension, or a query without a value. Ordinary text such as `km/h` has
// this form too, so it only counts where a value can become an image URL.
const RELATIVE_URL_PATTERN = /[^\s/]\/[^\s/]|\?[^\s\w?]*[\p{L}\p{N}_]/u
const IMAGE_EXTENSION_PATTERN = /^(?:apng|avif|bmp|gif|ico|jfif|jpe?g|png|svg|webp)$/iu
// Embedded images and fonts load nothing. Other `data:` types, such as `text/css`, can.
const EMBEDDED_DATA_PATTERN = /^data:(?:(?:image|font)\/|application\/(?:x-)?(?:font|octet-stream|vnd\.ms-fontobject))/iu
// rrweb joins the text nodes of a `<style>` element with this marker, also in the middle of a token.
const SPLIT_MARKER = '/* rr_split */'
const MAY_HOLD_URL_PATTERN = /["'\\]|url|image-set|src\(|\/\*|:\/\//iu

const PLAIN_RUN = /[\t\n\f\r ]+/uy
const NAME_RUN = /[-\w\u{80}-\u{10ffff}]+/uy
const DOUBLE_QUOTED_RUN = /[^"\\\n\r\f]+/uy
const SINGLE_QUOTED_RUN = /[^'\\\n\r\f]+/uy
const UNQUOTED_URL_RUN = /[^\\)"'(\t\n\f\r ]+/uy
const BAD_URL_RUN = /[^\\)]+/uy
const HEX_ESCAPE = /[\da-f]{1,6}(?:\r\n|[\t\n\f\r ])?/iuy

/**
 * Returns the `#id` form of a URL that names an element of the recorded page, such as the target of
 * `filter: url(#blur)`. Returns undefined for any other URL.
 */
export type ElementReference = (url: string) => string | undefined

export interface CssUrlRules {
  /** Replaces each image URL. When undefined, image URLs stay and are only cleaned. */
  placeholder: string | undefined
  elementReference: ElementReference
  /** Removes private parts from a URL that stays, and returns the same text when it has none. */
  cleanUrl?: (url: string) => string
  /** Set when URLs are recorded as they are, apart from those longer than this. */
  onlyLongerThan?: number
}

const RESOLVED_URL_PATTERN = /url\s*\(\s*["']?(?:[a-z][\d+.a-z-]*:)?\/\//iu
// A quoted argument is a string, which the scanner checks by itself.
const RESOLVED_ARGUMENT = /\s*(?:[a-z][\d+.a-z-]*:)?\/\//iuy

// CSS reads U+0000 as U+FFFD, so a NUL before `data:` makes a relative path.
function isEmbeddedData(url: string): boolean {
  return EMBEDDED_DATA_PATTERN.test(trimUrlWhitespace(url.split('\0').join('\uFFFD')))
}

/** A range of stylesheet text, from `start` up to `end`, and the text that replaces it. */
interface CssReplacement {
  start: number
  end: number
  text: string
  comment: boolean
}

/**
 * Replace each image URL in stylesheet text with `placeholder`. Image URLs are the values of
 * `url()`, strings in functions such as `image-set()`, and strings elsewhere that look like a URL.
 * The text keeps `@font-face` sources, `@import` and `@namespace` URLs, and embedded `data:` images
 * and fonts. An element reference such as `url(#gradient)` becomes its `#id` form, which playback
 * resolves in the replayed document. Comments are emptied, and a statement that the browser discards
 * as malformed is discarded here too, because its text cannot be read reliably.
 * Returns `css` itself when nothing changes.
 */
export function maskCssImageUrls(css: string, placeholder: string, elementReference: ElementReference): string {
  return rewriteCssUrls(css, { elementReference, placeholder })
}

export function rewriteCssUrls(css: string, rules: CssUrlRules): string {
  if (!mayHoldCssUrl(css, rules)) {
    return css
  }
  if (!css.includes(SPLIT_MARKER)) {
    return applyReplacements([css], css, new CssUrlScanner(css, rules).scan())[0] ?? css
  }
  const parts = css.split(SPLIT_MARKER)
  return rewriteCssParts(parts, rules).join(SPLIT_MARKER)
}

/**
 * Rewrite stylesheet text that is split into parts, such as the text nodes of a `<style>` element. A
 * token can start in one part and end in a later one. The part where a replacement starts holds its
 * text, and the later parts leave out the rest of the token. An unchanged part is returned as is.
 */
export function rewriteCssParts(parts: readonly string[], rules: CssUrlRules): string[] {
  const css = parts.join('')
  return mayHoldCssUrl(css, rules) ? applyReplacements(parts, css, new CssUrlScanner(css, rules).scan()) : [...parts]
}

/** Rewrite the value of one declaration, such as a `style.setProperty()` change. */
export function rewriteCssDeclarationValue(property: string, value: string, rules: CssUrlRules): string {
  if (!mayHoldCssUrl(value, rules)) {
    return value
  }
  return applyReplacements([value], value, new CssUrlScanner(value, rules, property).scan())[0] ?? value
}

export function maskCssDeclarationValue(property: string, value: string, placeholder: string, elementReference: ElementReference): string {
  return rewriteCssDeclarationValue(property, value, { elementReference, placeholder })
}

/**
 * Rewrite an inline `style`, or the value of one property of it. Returns undefined when more than its
 * comments would change.
 */
export function rewriteInlineStyle(css: string, rules: CssUrlRules, property?: string): string | undefined {
  if (!mayHoldCssUrl(css, rules)) {
    return css
  }
  const replacements = new CssUrlScanner(css, rules, property).scan()
  return replacements.every(({ comment }) => comment) ? applyReplacements([css], css, replacements)[0] : undefined
}

function mayHoldCssUrl(css: string, { onlyLongerThan = 0 }: CssUrlRules): boolean {
  return css.length > onlyLongerThan && MAY_HOLD_URL_PATTERN.test(css)
}

function applyReplacements(parts: readonly string[], css: string, replacements: readonly CssReplacement[]): string[] {
  let index = 0
  let copiedUntil = 0
  let partStart = 0
  return parts.map((part) => {
    const partEnd = partStart + part.length
    if (copiedUntil <= partStart && (replacements[index]?.start ?? css.length) >= partEnd) {
      copiedUntil = partEnd
      partStart = partEnd
      return part
    }
    let result = ''
    for (;;) {
      const replacement = replacements[index]
      if (replacement === undefined || replacement.start >= partEnd) {
        break
      }
      result += css.slice(copiedUntil, replacement.start) + replacement.text
      copiedUntil = replacement.end
      index++
    }
    if (copiedUntil < partEnd) {
      result += css.slice(copiedUntil, partEnd)
      copiedUntil = partEnd
    }
    partStart = partEnd
    return result
  })
}

/** How a string is read: by what it looks like, as a URL, or as a value that can become a URL. */
type StringContext = 'text' | 'url' | 'value'

interface Frame {
  close: string
  context: StringContext
  /** Whether the frame holds declarations and rules, rather than part of a value or a prelude. */
  rules: boolean
  fontFace: boolean
  /** Whether the frame holds a selector, where `.png` is a class. */
  selector: boolean
}

// A CSS tokenizer after CSS Syntax Level 3, with one stack for blocks and functions. Each character is
// read once, and each token is judged from the state at that point. A URL stays only in a context
// that the scanner identifies exactly.
class CssUrlScanner {
  private readonly replacements: CssReplacement[] = []
  private readonly frames: Frame[] = []
  private position = 0

  // The current declaration, at-rule, or rule prelude.
  private statementStart = 0
  private firstReplacement = 0
  private tokens = 0
  private firstName: string | undefined
  private atRule: { name: string; end: number } | undefined
  // The property name, or '' when the text before the colon is not one name.
  private property: string | undefined
  private valueStart = 0
  private malformed = false
  // Text outside strings and `url()` that looks like part of a URL.
  private holdsPath = false
  private holdsSlash = false
  private holdsClassOrLayer = false
  private holdsSlashInNames = false

  private readonly css: string
  private readonly rules: CssUrlRules
  private readonly singleValue: boolean

  constructor(css: string, rules: CssUrlRules, property?: string) {
    this.css = css
    this.rules = rules
    this.singleValue = property !== undefined
    this.property = property?.toLowerCase()
  }

  scan(): CssReplacement[] {
    const { css } = this
    while (this.position < css.length) {
      const char = css[this.position] ?? ''
      if (this.skip(PLAIN_RUN)) {
        continue
      }
      if (char === '/' && css[this.position + 1] === '*') {
        this.scanComment()
      } else if (char === '"' || char === "'") {
        this.scanString()
        this.tokens++
      } else if (char === '#' || char === '@') {
        this.scanPrefixedName(char)
        this.tokens++
      } else if (this.startsName(this.position)) {
        this.scanName()
        this.tokens++
      } else if (char >= '0' && char <= '9') {
        this.consumeName()
        this.rejectCall()
        this.tokens++
      } else {
        this.scanPunctuation(char)
      }
    }
    this.endStatement(css.length)
    return this.replacements
  }

  private scanPunctuation(char: string): void {
    const frame = this.frames.at(-1)
    const start = this.position
    this.position++
    if (char === '(' || char === '[') {
      this.push(char === '(' ? ')' : ']', this.context())
    } else if (char === '{') {
      const inValue = this.singleValue || (frame !== undefined && !frame.rules) || this.property?.startsWith('--') === true
      if (inValue) {
        this.push('}', this.context())
      } else {
        const fontFace = this.atRule?.name === 'font-face' && this.tokens === 1
        this.endPrelude(start)
        this.frames.push({ close: '}', context: 'text', fontFace, rules: true, selector: false })
        this.startStatement()
        return
      }
    } else if (char === ';' && (frame === undefined || frame.rules)) {
      if (this.singleValue) {
        this.malformed = true
      } else {
        this.endStatement(start)
        this.startStatement()
        return
      }
    } else if (char === '}' && !this.singleValue && (frame === undefined || frame.rules)) {
      this.endStatement(start)
      this.frames.pop()
      this.startStatement()
      return
    } else if (char === ')' || char === ']' || char === '}') {
      // An unmatched bracket makes the browser discard the statement. One that closes a different
      // bracket is part of the open one.
      if (frame?.close === char) {
        this.frames.pop()
      } else if (frame === undefined || frame.rules) {
        this.malformed = true
      }
    } else if (char === ':') {
      if (this.property === undefined && this.atRule === undefined && (frame === undefined || frame.rules)) {
        this.property = this.tokens === 1 ? (this.firstName ?? '') : ''
        this.valueStart = this.position
      }
      // Only a URL has this form outside strings, and no browser reads one there.
      if (this.css.startsWith('//', this.position)) {
        this.malformed ||= this.masks()
      }
    } else if (char === '/') {
      this.holdsSlash = true
      this.holdsSlashInNames ||= this.namesClassOrLayer()
    }
    this.tokens++
  }

  private push(close: string, context: StringContext, selector = this.frames.at(-1)?.selector ?? false): void {
    this.frames.push({ close, context, fontFace: false, rules: false, selector })
  }

  // Each frame stores its context when it opens, so a deep nesting is not searched for each string.
  private context(): StringContext {
    const frame = this.frames.at(-1)
    if (frame !== undefined && !frame.rules) {
      return frame.context
    }
    return this.holdsValue() ? 'value' : 'text'
  }

  /** Whether `var()` can turn the declaration's value into an image URL in a rule the scanner does not see. */
  private holdsValue(): boolean {
    const { property } = this
    return property !== undefined && (property === '' || property.startsWith('--') || VALUE_DESCRIPTORS.has(property))
  }

  private masks(): boolean {
    return this.rules.placeholder !== undefined
  }

  private startStatement(): void {
    this.statementStart = this.position
    this.firstReplacement = this.replacements.length
    this.tokens = 0
    this.firstName = undefined
    this.atRule = undefined
    this.property = undefined
    this.malformed = false
    this.holdsPath = false
    this.holdsSlash = false
    this.holdsClassOrLayer = false
    this.holdsSlashInNames = false
  }

  // No class or layer name holds a slash, so with one the text is a path.
  private hasPath(): boolean {
    return this.holdsPath || (this.holdsClassOrLayer && this.holdsSlashInNames)
  }

  private endStatement(end: number): void {
    const isUnnamed = this.property === undefined || this.property === ''
    if (!this.malformed && !this.hasPath() && !(isUnnamed && this.hasLooseSlash())) {
      return
    }
    if (isUnnamed) {
      this.discard(this.atRule?.end ?? this.statementStart, end, '')
    } else {
      // The browser ignores a declaration with an invalid value, and keeps an earlier valid one. An
      // empty value would replace the earlier one, because it is valid in a custom property.
      this.discard(this.valueStart, end, '!')
    }
  }

  private endPrelude(end: number): void {
    // A class can have the name of an image extension, so a path only counts in an at-rule.
    if (this.malformed || (this.hasPath() && this.atRule !== undefined) || this.hasLooseSlash()) {
      // The browser keeps a media rule with an unreadable query, and later changes address rules by
      // index, so the rule has to stay.
      this.discard(this.atRule?.end ?? this.statementStart, end, this.atRule?.name === 'media' ? ' not all' : '')
    }
  }

  // No selector or declaration name holds a slash. After an unmatched quote, the text of a string is
  // read as such a statement.
  private hasLooseSlash(): boolean {
    return this.holdsSlash && this.atRule === undefined && this.masks()
  }

  private discard(start: number, end: number, text: string): void {
    // A comment before `start` is not part of what is discarded, so it stays emptied.
    while (this.replacements.length > this.firstReplacement && (this.replacements.at(-1)?.end ?? 0) > start) {
      this.replacements.pop()
    }
    this.replace(start, end, text)
  }

  private scanComment(): void {
    const start = this.position
    const end = this.css.indexOf('*/', start + 2)
    this.position = end === -1 ? this.css.length : end + 2
    this.emptyComment(start, this.position)
  }

  // A comment loads nothing, but its text is stored, and playback does not need it.
  private emptyComment(start: number, end: number): void {
    const text = this.css.slice(start, end)
    if (text !== '/**/' && (this.masks() || this.mayHoldAddress(text))) {
      this.replacements.push({ comment: true, end, start, text: '/**/' })
    }
  }

  // rrweb also resolves `url()` in a comment and in the text of a string, so that can hold the page address.
  private mayHoldAddress(text: string): boolean {
    const { onlyLongerThan } = this.rules
    return onlyLongerThan === undefined
      ? /[?@]/u.test(text) || RESOLVED_URL_PATTERN.test(text)
      : text.length > onlyLongerThan && /url\s*\(/iu.test(text)
  }

  private holdsResolvedUrl(text: string): boolean {
    const holdsFunction = isEmbeddedData(text) ? RESOLVED_URL_PATTERN.test(text) : /url\s*\(/iu.test(text)
    return holdsFunction && (this.masks() || this.mayHoldAddress(text))
  }

  private scanString(): void {
    const start = this.position
    const keeps = this.keepsUrl()
    const { closed, text } = this.consumeString()
    if (!closed) {
      this.malformed = true
      return
    }
    const context = this.context()
    if (context !== 'url' && !keeps && !isUrlLike(text, context === 'value')) {
      return
    }
    const kept = this.holdsResolvedUrl(text) ? undefined : this.keptUrl(text, keeps)
    if (kept === text) {
      return
    }
    // A placeholder keeps a value usable as an image. Elsewhere the page would show it as text, and a
    // relative path in a custom property can also be text, such as `km/h`.
    const isText = context === 'text' || (context === 'value' && !isUrlLike(text, false))
    const masked = isText && !keeps ? '' : (this.rules.placeholder ?? '')
    this.replace(start, this.position, quoteCss(kept ?? masked))
  }

  private scanPrefixedName(prefix: string): void {
    const start = this.position
    this.position++
    if (prefix === '#') {
      this.consumeName()
      this.rejectCall()
      return
    }
    if (!this.startsName(this.position)) {
      return
    }
    const name = this.consumeName()
    if (name.toLowerCase().endsWith('url')) {
      this.rejectCall()
    }
    if (this.tokens === 0 && this.property === undefined) {
      const isEscaped = this.css.slice(start + 1, this.position) !== name
      this.atRule = { end: this.position, name: isEscaped ? '' : name.toLowerCase() }
    }
  }

  private namesClassOrLayer(): boolean {
    const atRule = this.atRule?.name
    return atRule === 'scope' || atRule === 'layer' || this.frames.at(-1)?.selector === true
  }

  // A number or a hash cannot start a function, so what follows is not a value the browser reads.
  private rejectCall(): void {
    this.malformed ||= this.css[this.position] === '('
  }

  private scanName(): void {
    const start = this.position
    const name = this.consumeName().toLowerCase()
    if (this.css[this.position] !== '(') {
      if (this.tokens === 0) {
        this.firstName = name
      }
      if (this.masks()) {
        const isExtension = this.css[start - 1] === '.' && IMAGE_EXTENSION_PATTERN.test(name)
        const isClassOrLayer = isExtension && this.namesClassOrLayer()
        this.holdsClassOrLayer ||= isClassOrLayer
        this.holdsPath ||=
          (isExtension && !isClassOrLayer) || (this.property !== undefined && name.length > 4 && URL_LIKE_PATTERN.test(name))
      }
      return
    }
    this.position++
    if (name === 'url') {
      this.scanUrl(start)
      return
    }
    if (name.endsWith('url')) {
      // An escape or a missing space can join a word with `url`, which leaves an unquoted URL as text.
      // The name of a custom function can end so without an escape, but rrweb resolves its argument too.
      RESOLVED_ARGUMENT.lastIndex = this.position
      this.malformed ||=
        this.masks() || !name.startsWith('--') || this.css.slice(start, this.position).includes('\\') || RESOLVED_ARGUMENT.test(this.css)
    }
    this.push(')', this.functionContext(name), name === 'selector' || undefined)
  }

  private functionContext(name: string): StringContext {
    if (SUBSTITUTION_FUNCTIONS.has(name)) {
      return this.context()
    }
    if (TEXT_FUNCTIONS.has(name)) {
      return 'text'
    }
    return name.startsWith('--') ? 'value' : 'url'
  }

  // `url(` holds either a quoted string followed by optional modifiers, or an unquoted URL.
  private scanUrl(start: number): void {
    const keeps = this.keepsUrl()
    this.skip(PLAIN_RUN)
    const quote = this.css[this.position]
    const firstComment = this.replacements.length
    let url: string | undefined
    if (quote === '"' || quote === "'") {
      const { closed, text } = this.consumeString()
      url = closed && !this.startsName(this.position) && this.skipUrlModifiers() ? text : undefined
    } else {
      url = this.consumeUnquotedUrl()
    }
    if (url === undefined) {
      this.malformed = true
      return
    }
    // rrweb finds only a lowercase `url(`. In another spelling it resolves a `url()` inside the string.
    const isOtherSpelling = !this.css.startsWith('url(', start)
    const kept = isOtherSpelling && this.holdsResolvedUrl(url) ? undefined : this.keptUrl(url, keeps)
    if (kept !== url) {
      this.replacements.length = firstComment
      this.replace(start, this.position, `url(${quoteCss(kept ?? this.rules.placeholder ?? '')})`)
    }
  }

  /** Whether a URL at this point loads a font or a stylesheet, or names a namespace. */
  private keepsUrl(): boolean {
    const frame = this.frames.at(-1)
    if (frame !== undefined) {
      return frame.fontFace && this.property === 'src'
    }
    const name = this.atRule?.name
    return (name === 'import' && this.tokens === 1) || (name === 'namespace' && this.tokens <= 2)
  }

  // Returns the URL to record in place of `url`, or undefined for the placeholder.
  private keptUrl(url: string, keeps: boolean): string | undefined {
    if (isEmbeddedData(url)) {
      return url
    }
    const reference = this.masks() ? this.rules.elementReference(url) : undefined
    if (reference !== undefined) {
      return reference
    }
    if (this.masks() && (!keeps || (this.atRule !== undefined && /^\s*data:/iu.test(url)))) {
      return undefined
    }
    return this.rules.cleanUrl === undefined ? url : this.rules.cleanUrl(url)
  }

  private consumeString(): { closed: boolean; text: string } {
    const { css } = this
    const quote = css[this.position]
    const run = quote === '"' ? DOUBLE_QUOTED_RUN : SINGLE_QUOTED_RUN
    this.position++
    let text = ''
    for (;;) {
      const start = this.position
      this.skip(run)
      text += css.slice(start, this.position)
      const char = css[this.position]
      if (char === quote) {
        this.position++
        return { closed: true, text }
      }
      if (char !== '\\') {
        // A newline or the end of the text. The browser discards the first, and accepts the second,
        // where the quote that opened this string can be the one that should have closed another.
        return { closed: false, text }
      }
      if (isNewline(css[this.position + 1])) {
        this.position += css.startsWith('\r\n', this.position + 1) ? 3 : 2
      } else {
        text += this.consumeEscape()
      }
    }
  }

  private consumeUnquotedUrl(): string | undefined {
    const { css } = this
    let text = ''
    while (this.position < css.length) {
      const start = this.position
      this.skip(UNQUOTED_URL_RUN)
      text += css.slice(start, this.position)
      const char = css[this.position]
      if (char === ')') {
        this.position++
        return text
      }
      if (char === '\\' && !isNewline(css[this.position + 1])) {
        text += this.consumeEscape()
      } else if (this.skip(PLAIN_RUN)) {
        if (css[this.position] !== ')') {
          break
        }
      } else {
        break
      }
    }
    // The browser skips a URL that it cannot read up to the next closing parenthesis.
    while (this.position < css.length && css[this.position] !== ')') {
      if (!this.skip(BAD_URL_RUN)) {
        this.position += 2
      }
    }
    this.position = Math.min(css.length, this.position + 1)
    return undefined
  }

  // Skips the modifiers after a quoted URL, and returns whether the function is closed.
  private skipUrlModifiers(): boolean {
    const { css } = this
    let depth = 0
    while (this.position < css.length) {
      const char = css[this.position] ?? ''
      if (char === '/' && css[this.position + 1] === '*') {
        this.scanComment()
      } else if (char === '"' || char === "'") {
        return false
      } else if (char === '\\') {
        this.consumeEscape()
      } else {
        this.position++
        if (char === '(') {
          depth++
        } else if (char === ')') {
          if (depth === 0) {
            return true
          }
          depth--
        } else if (char === ':' || char === ';' || char === '{' || char === '}') {
          return false
        }
      }
    }
    return false
  }

  private startsName(position: number): boolean {
    const { css } = this
    const char = css[position] ?? ''
    if (char === '-') {
      const next = css[position + 1] ?? ''
      return next === '-' || isNameStart(next) || (next === '\\' && !isNewline(css[position + 2]))
    }
    return isNameStart(char) || (char === '\\' && !isNewline(css[position + 1]))
  }

  private consumeName(): string {
    const { css } = this
    let name = ''
    for (;;) {
      const start = this.position
      this.skip(NAME_RUN)
      name += css.slice(start, this.position)
      if (css[this.position] !== '\\' || isNewline(css[this.position + 1])) {
        return name
      }
      name += this.consumeEscape()
    }
  }

  // Decodes the escape at the current backslash: up to six hex digits and one whitespace, or one
  // literal character.
  private consumeEscape(): string {
    const { css } = this
    const start = ++this.position
    if (!this.skip(HEX_ESCAPE)) {
      const codePoint = css.codePointAt(start)
      const char = codePoint === undefined ? '' : String.fromCodePoint(codePoint)
      this.position += char.length
      return char
    }
    const codePoint = Number.parseInt(css.slice(start, this.position), 16)
    return codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ? '\uFFFD'
      : String.fromCodePoint(codePoint)
  }

  private skip(run: RegExp): boolean {
    run.lastIndex = this.position
    if (!run.test(this.css)) {
      return false
    }
    this.position = run.lastIndex
    return true
  }

  private replace(start: number, end: number, text: string): void {
    this.replacements.push({ comment: false, end, start, text })
  }
}

function isUrlLike(text: string, canBecomeUrl: boolean): boolean {
  // The URL parser removes tabs and newlines anywhere, and C0 controls and spaces around a URL.
  const url = trimUrlWhitespace(text.replace(/[\t\n\r]/gu, ''))
  return /^data:/iu.test(url) || URL_LIKE_PATTERN.test(url) || (canBecomeUrl && RELATIVE_URL_PATTERN.test(url))
}

// JSON writes control characters as `\u0001`, which CSS reads as the letter `u` and digits.
function quoteCss(text: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are what has to be escaped here.
  const escaped = text.replace(/["\\]/gu, '\\$&').replace(/[\0-\x1f\x7f]/gu, (char) => `\\${char.charCodeAt(0).toString(16)} `)
  return `"${escaped}"`
}

function isNameStart(char: string): boolean {
  return /^[_a-z\u{80}-\u{10ffff}]/iu.test(char)
}

// Unlike `String.prototype.trim()`, this keeps Unicode spaces such as U+00A0, as the URL parser does.
// So `\a0 data:` is a relative path, not a `data:` URL.
function trimUrlWhitespace(text: string): string {
  let start = 0
  let end = text.length
  while (start < end && text.charCodeAt(start) <= 0x20) {
    start++
  }
  while (end > start && text.charCodeAt(end - 1) <= 0x20) {
    end--
  }
  return text.slice(start, end)
}

function isNewline(char: string | undefined): boolean {
  return char === '\n' || char === '\r' || char === '\f'
}
