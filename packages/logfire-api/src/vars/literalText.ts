import { createPlaceholderId } from './placeholder'
import type { RenderBudget } from './templateEngine'

/**
 * Keeps text that is data out of the template passes. Composition inserts a token for the text, the
 * `{{...}}` pass runs over the tokens, and the text replaces them when no pass is left to evaluate it.
 */
export class LiteralTexts {
  private prefix: string | undefined
  private readonly texts: string[] = []

  /** Replaces the tokens in serialized JSON. The inserted text is not scanned again. */
  restore(serializedValue: string, budget: RenderBudget): string {
    return this.replaceTokens(serializedValue, (text) => {
      budget.spendCharacters(text.length)
      return JSON.stringify(text).slice(1, -1)
    })
  }

  /** Replaces the tokens in text that is used as a key and not as output. */
  restoreText(value: string, budget: RenderBudget): string {
    return this.replaceTokens(value, (text) => {
      budget.spendCharacters(text.length)
      return text
    })
  }

  protectText(text: string): string {
    // A token is truthy, so it would change an `if` on an empty text.
    if (text === '') {
      return text
    }
    this.prefix ??= `\uE000${createPlaceholderId()}_`
    this.texts.push(text)
    return `${this.prefix}${String(this.texts.length - 1)}\uE001`
  }

  private replaceTokens(value: string, replace: (text: string) => string): string {
    if (this.prefix === undefined) {
      return value
    }
    return value.replaceAll(new RegExp(`${this.prefix}(\\d+)\uE001`, 'gu'), (token, index: string) => {
      const text = this.texts[Number(index)]
      return text === undefined ? token : replace(text)
    })
  }
}
