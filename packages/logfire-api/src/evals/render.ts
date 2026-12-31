/* eslint-disable @typescript-eslint/no-non-null-assertion */
/**
 * Plain-text report renderer. No `rich` equivalent; we hand-roll a compact
 * fixed-width table that's readable in a TTY and reasonable in CI logs.
 */

import type { EvaluationReport, ReportCase, ReportCaseFailure } from './reporting'

import { floorCodePointBoundary } from '../formatter'
import { attributeJsonReplacer } from '../serializeAttributes'

export interface RenderOptions {
  includeFailures?: boolean
  includeInput?: boolean
  includeOutput?: boolean
}

export function renderReport<I, O, M>(report: EvaluationReport<I, O, M>, opts: RenderOptions = {}): string {
  const lines: string[] = []
  lines.push(`Experiment: ${escapeControlCharacters(report.name)}`)
  lines.push(`Cases: ${report.cases.length.toString()}, Failures: ${report.failures.length.toString()}`)

  if (report.cases.length > 0) {
    lines.push('')
    lines.push(...renderCaseTable(report.cases, opts))
  }

  if ((opts.includeFailures ?? true) && report.failures.length > 0) {
    lines.push('')
    lines.push('Failures:')
    for (const f of report.failures) {
      lines.push(...renderFailure(f))
    }
  }

  if (report.analyses.length > 0) {
    lines.push('')
    lines.push(`Analyses: ${report.analyses.length.toString()}`)
    for (const a of report.analyses) {
      lines.push(`  • ${escapeControlCharacters(a.title)} (${escapeControlCharacters(a.type)})`)
    }
  }

  return lines.join('\n')
}

function renderCaseTable<I, O, M>(cases: readonly ReportCase<I, O, M>[], opts: RenderOptions): string[] {
  const headers = ['name', 'duration(s)']
  if (opts.includeInput === true) {
    headers.push('input')
  }
  if (opts.includeOutput === true) {
    headers.push('output')
  }
  headers.push('scores', 'labels', 'assertions')

  const rows: string[][] = []
  for (const c of cases) {
    const row: string[] = [c.name, c.task_duration.toFixed(3)]
    if (opts.includeInput === true) {
      row.push(truncate(stringifyCell(c.inputs), 30))
    }
    if (opts.includeOutput === true) {
      row.push(truncate(stringifyCell(c.output), 30))
    }
    row.push(formatResultMap(c.scores), formatResultMap(c.labels), formatResultMap(c.assertions))
    rows.push(row)
  }

  return formatTable(
    headers,
    rows.map((row) => row.map((cell) => escapeControlCharacters(cell)))
  )
}

function renderFailure(f: ReportCaseFailure): string[] {
  // Typed as a string, but an error class can define any `message`.
  const rawMessage: unknown = f.error_message
  // The bar keeps continuation lines apart from the lines of the report.
  const message = String(rawMessage)
    .split(/\r\n|\r|\n/u)
    .map((line) => escapeControlCharacters(line))
    .join('\n    | ')
  return [`  ✗ ${escapeControlCharacters(f.name)}: ${escapeControlCharacters(f.error_type)}: ${message}`]
}

/** Terminals act on control characters, and names, labels and errors can come from a model or a remote service. */
export function escapeControlCharacters(text: unknown): string {
  return String(text).replace(/[\p{Cc}\u2028\u2029]/gu, (char) => {
    const escaped = JSON.stringify(char).slice(1, -1)
    // JSON leaves DEL and the C1 range as they are.
    return escaped === char ? `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}` : escaped
  })
}

function formatResultMap(m: Record<string, { value: unknown }>): string {
  const entries = Object.entries(m)
  if (entries.length === 0) {
    return '-'
  }
  return entries.map(([k, r]) => `${k}=${formatValue(r.value)}`).join(', ')
}

function formatValue(v: unknown): string {
  if (typeof v === 'boolean') {
    return v ? '✓' : '✗'
  }
  if (typeof v === 'number') {
    return v.toFixed(3).replace(/\.?0+$/u, '')
  }
  return String(v)
}

/**
 * Total where `JSON.stringify` is not: it hands back `undefined` (not a string) for `undefined`,
 * a function or a symbol, which crashed the whole render at `truncate`, and it throws on a
 * BigInt at any depth. A task typed `Promise<void>` reaches both cells.
 */
function stringifyCell(value: unknown): string {
  try {
    const serialized: unknown = JSON.stringify(value, attributeJsonReplacer)
    return typeof serialized === 'string' ? serialized : String(value)
  } catch {
    return '[unserializable]'
  }
}

function truncate(s: string, max: number): string {
  if (s.length <= max) {
    return s
  }
  return `${s.slice(0, floorCodePointBoundary(s, max - 1))}…`
}

// Every row is padded to the widest cell, so one very long cell would be paid for by all of them.
// A longer cell is printed in full and only its own row runs past the table.
const MAX_COLUMN_WIDTH = 200

function formatTable(headers: string[], rows: string[][]): string[] {
  const widths = headers.map((h, i) => {
    const widest = rows.reduce((width, row) => Math.max(width, (row[i] ?? '').length), h.length)
    return Math.min(widest, MAX_COLUMN_WIDTH)
  })
  const sep = (ch: string): string => `+${widths.map((w) => ch.repeat(w + 2)).join('+')}+`
  const formatRow = (cells: string[]): string => `| ${cells.map((c, i) => c.padEnd(widths[i]!)).join(' | ')} |`
  return [sep('-'), formatRow(headers), sep('='), ...rows.map(formatRow), sep('-')]
}
