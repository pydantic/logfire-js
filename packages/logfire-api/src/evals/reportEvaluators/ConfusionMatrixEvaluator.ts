import type { ReportCase } from '../reporting'

import { registerReportEvaluator } from '../registry'
import { ReportEvaluator } from '../ReportEvaluator'
import { scrubByKey, valueText } from '../scrubbing'
import type { ConfusionMatrixAnalysis, ReportEvaluatorContext } from '../ReportEvaluator'

export type ExtractFrom = 'expected_output' | 'labels' | 'metadata' | 'output'

interface ExtractOpts {
  from: ExtractFrom
  key?: string
}

export interface ConfusionMatrixOptions {
  expected?: ExtractOpts
  expected_from?: ExtractFrom
  expected_key?: string
  expectedFrom?: ExtractFrom
  expectedKey?: string
  predicted?: ExtractOpts
  predicted_from?: ExtractFrom
  predicted_key?: string
  predictedFrom?: ExtractFrom
  predictedKey?: string
  title?: string
}

/**
 * Builds a confusion matrix from the report cases. Counts each (expected, predicted)
 * label pair. Mirrors pydantic-evals' `ConfusionMatrixEvaluator`.
 */
export class ConfusionMatrixEvaluator extends ReportEvaluator {
  static override evaluatorName = 'ConfusionMatrixEvaluator'

  readonly expected: ExtractOpts
  readonly predicted: ExtractOpts
  readonly title: string

  constructor(opts: ConfusionMatrixOptions = {}) {
    super()
    const predictedKey = opts.predictedKey ?? opts.predicted_key
    this.predicted = opts.predicted ?? {
      from: opts.predictedFrom ?? opts.predicted_from ?? 'output',
      ...(predictedKey !== undefined ? { key: predictedKey } : {}),
    }
    const expectedKey = opts.expectedKey ?? opts.expected_key
    this.expected = opts.expected ?? {
      from: opts.expectedFrom ?? opts.expected_from ?? 'expected_output',
      ...(expectedKey !== undefined ? { key: expectedKey } : {}),
    }
    this.title = opts.title ?? 'Confusion Matrix'
  }

  static jsonSchema(): Record<string, unknown> {
    const fromSchema = { enum: ['expected_output', 'labels', 'metadata', 'output'] }
    return {
      additionalProperties: false,
      properties: {
        expected_from: { ...fromSchema, default: 'expected_output' },
        expected_key: { type: 'string' },
        predicted_from: { ...fromSchema, default: 'output' },
        predicted_key: { type: 'string' },
        title: { default: 'Confusion Matrix', type: 'string' },
      },
      type: 'object',
    }
  }

  evaluate(ctx: ReportEvaluatorContext): ConfusionMatrixAnalysis {
    const pairs: { expected: string; predicted: string }[] = []
    // Each label with the text to export for it. Rows stay separate when two labels scrub to the
    // same text, so the counts remain correct.
    const labels = new Map<string, string>()

    for (const c of ctx.report.cases) {
      if (!isReportCase(c)) {
        continue
      }
      const predicted = extractLabel(c, this.predicted)
      const expected = extractLabel(c, this.expected)
      if (predicted === null || expected === null) {
        continue
      }
      pairs.push({ expected: expected.label, predicted: predicted.label })
      for (const { exported, label } of [expected, predicted]) {
        if (!labels.has(label) || exported !== label) {
          labels.set(label, exported)
        }
      }
    }

    const classLabels = [...labels.keys()].sort()
    const index = new Map(classLabels.map((label, i) => [label, i] as const))
    const matrix = classLabels.map(() => classLabels.map(() => 0))
    for (const { expected, predicted } of pairs) {
      const rowIndex = index.get(expected)
      const colIndex = index.get(predicted)
      const row = rowIndex === undefined ? undefined : matrix[rowIndex]
      if (row !== undefined && colIndex !== undefined) {
        row[colIndex] = (row[colIndex] ?? 0) + 1
      }
    }
    return {
      class_labels: classLabels.map((label) => labels.get(label) ?? label),
      matrix,
      title: this.title,
      type: 'confusion_matrix',
    }
  }

  override toJSON(): null | Record<string, unknown> {
    const out: Record<string, unknown> = {}
    if (this.predicted.from !== 'output') {
      out['predicted_from'] = this.predicted.from
    }
    if (this.predicted.key !== undefined) {
      out['predicted_key'] = this.predicted.key
    }
    if (this.expected.from !== 'expected_output') {
      out['expected_from'] = this.expected.from
    }
    if (this.expected.key !== undefined) {
      out['expected_key'] = this.expected.key
    }
    if (this.title !== 'Confusion Matrix') {
      out['title'] = this.title
    }
    return Object.keys(out).length === 0 ? null : out
  }
}
registerReportEvaluator(ConfusionMatrixEvaluator)

function isReportCase(c: unknown): c is ReportCase {
  return typeof c === 'object' && c !== null && 'output' in c && 'task_duration' in c
}

interface ExtractedLabel {
  exported: string
  label: string
}

function keyedLabel(from: 'labels' | 'metadata', key: string, value: unknown): ExtractedLabel {
  return { exported: scrubByKey(from, key, value), label: valueText(value) }
}

function plainLabel(value: unknown): ExtractedLabel | null {
  if (value === undefined || value === null) {
    return null
  }
  const label = valueText(value)
  return { exported: label, label }
}

function extractLabel(c: ReportCase, opts: ExtractOpts): ExtractedLabel | null {
  switch (opts.from) {
    case 'expected_output':
      return plainLabel(c.expected_output)
    case 'labels': {
      if (opts.key === undefined) {
        throw new Error("'key' is required when from='labels'")
      }
      const r = c.labels[opts.key]
      return r === undefined ? null : keyedLabel('labels', opts.key, r.value)
    }
    case 'metadata': {
      if (c.metadata === undefined || c.metadata === null) {
        return null
      }
      if (opts.key === undefined) {
        return plainLabel(c.metadata)
      }
      const v = (c.metadata as Record<string, unknown>)[opts.key]
      return v === undefined || v === null ? null : keyedLabel('metadata', opts.key, v)
    }
    case 'output':
      return plainLabel(c.output)
    default:
      return null
  }
}
