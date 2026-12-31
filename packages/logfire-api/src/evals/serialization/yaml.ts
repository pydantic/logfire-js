/**
 * Dataset text read/write. Wrapper around `js-yaml` so the rest of evals can stay
 * library-agnostic.
 */

import { dump as yamlDump, load as yamlLoad, YAMLException } from 'js-yaml'

import { isSensitive } from '../scrubbing'

export function parseYaml(text: string): unknown {
  try {
    return yamlLoad(text)
  } catch (error) {
    // js-yaml quotes the lines around the error, cut to a column window that can lose the start of a
    // key, so scrubbing could not tell what the quoted value is. The position is enough to find it.
    // Errors about the whole stream have no position and quote nothing.
    const mark = error instanceof YAMLException ? (error.mark as undefined | YAMLException['mark']) : undefined
    if (!(error instanceof YAMLException) || mark === undefined || !isSensitive(text)) {
      throw error
    }
    // Some reasons name an alias or a tag, which is source text too.
    const reason = error.reason.replace(/".*"|!<.*>|: .*$/gsu, '...')
    throw new YAMLException(reason, { column: mark.column, line: mark.line } as YAMLException['mark'])
  }
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    if (!(error instanceof SyntaxError) || !isSensitive(text)) {
      throw error
    }
    // Engines quote the source in different ways, so only the position is taken from their message.
    const position = /position \d+|line \d+ column \d+/u.exec(error.message)?.[0]
    // eslint-disable-next-line preserve-caught-error -- reported errors include their cause, which has the quote.
    throw new SyntaxError(`Dataset text is not valid JSON${position === undefined ? '' : ` (${position})`}`)
  }
}

export function stringifyYaml(value: unknown, opts: { sortKeys?: boolean } = {}): string {
  return yamlDump(value, { lineWidth: 120, noRefs: true, sortKeys: opts.sortKeys ?? false })
}
