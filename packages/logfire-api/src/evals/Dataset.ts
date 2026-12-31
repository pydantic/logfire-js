import type { Span } from '@opentelemetry/api'

import pRetry from 'p-retry'

import type { CaseLifecycle, CaseLifecycleClass } from './CaseLifecycle'
import type { Evaluator } from './Evaluator'
import type { ReportAnalysis, ReportEvaluator } from './ReportEvaluator'
import type {
  EvaluateOptions,
  EvaluatorClass,
  EvaluatorContext,
  EvaluatorFailureRecord,
  ReportEvaluatorClass,
  RetryConfig,
  TaskRunState,
} from './types'

import { Case } from './Case'
import type { CaseOptions } from './Case'
import {
  ATTR_ASSERTION_PASS_RATE,
  ATTR_ASSERTIONS,
  ATTR_ATTRIBUTES,
  ATTR_CASE_NAME,
  ATTR_DATASET_NAME,
  ATTR_EXPECTED_OUTPUT,
  ATTR_INPUTS,
  ATTR_LABELS,
  ATTR_METADATA,
  ATTR_METRICS,
  ATTR_N_CASES,
  ATTR_NAME,
  ATTR_OUTPUT,
  ATTR_SCORES,
  ATTR_TASK_DURATION,
  ATTR_TASK_NAME,
  EXPERIMENT_ANALYSES_KEY,
  EXPERIMENT_METADATA_KEY,
  EXPERIMENT_REPEAT_KEY,
  EXPERIMENT_REPORT_EVALUATOR_FAILURES_KEY,
  EXPERIMENT_SOURCE_CASE_NAME_KEY,
  GEN_AI_OPERATION_NAME,
  OPERATION_EXPERIMENT,
  SPAN_MSG_TEMPLATE_REPORT_EVALUATOR,
  SPAN_NAME_CASE,
  SPAN_NAME_EXECUTE,
  SPAN_NAME_EXPERIMENT,
  SPAN_NAME_REPORT_EVALUATOR_LITERAL,
} from './constants'
import { runWithTaskRun } from './currentTaskRun'
import { buildEvaluatorFailureRecord } from './evaluatorResults'
import { extractMetricsFromSpanTree } from './extractMetrics'
import { evalsSpan, setEvalsSpanAttributes } from './internal'
import { escapeControlCharacters } from './render'
import { computeAssertionPassRate, computeAverages } from './reporting'
import type { EvaluationReport, ReportCase, ReportCaseFailure } from './reporting'
import { runEvaluators } from './runEvaluators'
import { hasNodeFs } from './runtime'
import { scrubLabelShares } from './scrubbing'
import { Semaphore } from './Semaphore'
import { buildDatasetJsonSchema, datasetFromObject, datasetToObject, parseJson, parseYaml, stringifyYaml } from './serialization'
import type { FromOptions, JsonSchema, ToOptions } from './serialization'
import type { SpanTree } from './spanTree'
import { buildSpanTree, getEvalsSpanProcessor, SpanTreeRecordingError } from './spanTree'

export interface DatasetOptions<Inputs, Output, Metadata = unknown> {
  cases?: readonly Case<Inputs, Output, Metadata>[]
  evaluators?: readonly Evaluator<Inputs, Output, Metadata>[]
  name: string
  reportEvaluators?: readonly ReportEvaluator<Inputs, Output, Metadata>[]
}

export class Dataset<Inputs = unknown, Output = unknown, Metadata = unknown> {
  cases: Case<Inputs, Output, Metadata>[]
  evaluators: Evaluator<Inputs, Output, Metadata>[]
  name: string
  reportEvaluators: ReportEvaluator<Inputs, Output, Metadata>[]

  constructor(opts: DatasetOptions<Inputs, Output, Metadata>) {
    this.name = opts.name
    this.cases = opts.cases ? [...opts.cases] : []
    this.evaluators = opts.evaluators ? [...opts.evaluators] : []
    this.reportEvaluators = opts.reportEvaluators ? [...opts.reportEvaluators] : []
    assertUniqueNames(this.cases)
  }

  static async fromFile<I = unknown, O = unknown, M = unknown>(filePath: string, options: FromOptions = {}): Promise<Dataset<I, O, M>> {
    if (!hasNodeFs()) {
      throw new Error('Dataset.fromFile is only supported on Node, Bun, and Deno (no filesystem in browser/CF Workers)')
    }
    const text = await readTextFile(filePath)
    const format: 'json' | 'yaml' = filePath.endsWith('.json') ? 'json' : 'yaml'
    const defaultName = options.defaultName ?? fileStem(filePath)
    return Dataset.fromText<I, O, M>(text, { ...options, defaultName, format })
  }

  static fromObject<I = unknown, O = unknown, M = unknown>(data: unknown, options: FromOptions = {}): Dataset<I, O, M> {
    return datasetFromObject<I, O, M>(data, options)
  }

  static fromText<I = unknown, O = unknown, M = unknown>(
    text: string,
    options: FromOptions & { format: 'json' | 'yaml' }
  ): Dataset<I, O, M> {
    const parsed = options.format === 'json' ? parseJson(text) : parseYaml(text)
    return datasetFromObject<I, O, M>(parsed, options)
  }

  addCase(opts: CaseOptions<Inputs, Output, Metadata>): void {
    const c = new Case(opts)
    this.cases.push(c)
    assertUniqueNames(this.cases)
  }

  addEvaluator(evaluator: Evaluator<Inputs, Output, Metadata>, options?: { specificCase?: string }): void {
    if (options?.specificCase !== undefined) {
      const target = this.cases.find((c) => c.name === options.specificCase)
      if (target === undefined) {
        throw new Error(`addEvaluator: no case named ${JSON.stringify(options.specificCase)}`)
      }
      ;(target.evaluators as Evaluator<Inputs, Output, Metadata>[]).push(evaluator)
    } else {
      this.evaluators.push(evaluator)
    }
  }

  async evaluate(
    task: (inputs: Inputs) => Output | Promise<Output>,
    options: EvaluateOptions<Inputs, Output, Metadata> = {}
  ): Promise<EvaluationReport<Inputs, Output, Metadata>> {
    const taskName = options.taskName ?? (task.name === '' ? 'task' : task.name)
    const experimentName = options.name ?? taskName
    const repeat = options.repeat ?? 1
    if (!Number.isInteger(repeat) || repeat < 1) {
      throw new Error(`Dataset.evaluate: repeat must be >= 1 (got ${repeat.toString()})`)
    }
    const totalCases = this.cases.length * repeat
    if (options.maxConcurrency !== undefined && (!Number.isInteger(options.maxConcurrency) || options.maxConcurrency < 1)) {
      throw new Error(`Dataset.evaluate: maxConcurrency must be a positive integer (got ${options.maxConcurrency.toString()})`)
    }

    const initialAttrs: Record<string, unknown> = {
      [ATTR_DATASET_NAME]: this.name,
      [ATTR_N_CASES]: totalCases,
      [ATTR_NAME]: experimentName,
      [ATTR_TASK_NAME]: taskName,
      [GEN_AI_OPERATION_NAME]: OPERATION_EXPERIMENT,
    }
    if (options.metadata !== undefined) {
      initialAttrs[ATTR_METADATA] = options.metadata
    }
    if (repeat > 1) {
      initialAttrs[EXPERIMENT_REPEAT_KEY] = repeat
    }

    return evalsSpan(
      SPAN_NAME_EXPERIMENT,
      { attributes: initialAttrs },
      async (experimentSpan): Promise<EvaluationReport<Inputs, Output, Metadata>> => {
        const sctx = experimentSpan.spanContext()
        const trace_id = sctx.traceId
        const span_id = sctx.spanId

        const sem = new Semaphore(options.maxConcurrency ?? Math.max(this.cases.length * repeat, 1))
        const cases: ReportCase<Inputs, Output, Metadata>[] = []
        const failures: ReportCaseFailure<Inputs, Output, Metadata>[] = []

        const expandedCases: { case: Case<Inputs, Output, Metadata>; positionalIndex: number; runIndex: number }[] = []
        this.cases.forEach((c, i) => {
          for (let r = 0; r < repeat; r++) {
            expandedCases.push({ case: c, positionalIndex: i, runIndex: r })
          }
        })

        let done = 0
        const runOne = async ({
          case: c,
          positionalIndex,
          runIndex,
        }: {
          case: Case<Inputs, Output, Metadata>
          positionalIndex: number
          runIndex: number
        }): Promise<void> => {
          if (isSignalAborted(options.signal)) {
            return
          }
          const release = await sem.acquire()
          if (isSignalAborted(options.signal)) {
            release()
            return
          }
          try {
            const sourceCaseName = c.name ?? `Case ${(positionalIndex + 1).toString()}`
            const caseName = repeat > 1 ? `${sourceCaseName} [${(runIndex + 1).toString()}/${repeat.toString()}]` : sourceCaseName
            const result = await runOneCase({
              caseName,
              dataset: this,
              datasetEvaluators: this.evaluators,
              originalCase: c,
              task,
              taskName,
              ...(options.lifecycle !== undefined ? { lifecycleClass: options.lifecycle } : {}),
              ...(options.retryEvaluators !== undefined ? { retryEvaluators: options.retryEvaluators } : {}),
              ...(options.retryTask !== undefined ? { retryTask: options.retryTask } : {}),
              ...(repeat > 1 ? { sourceCaseName } : {}),
            })
            if ('error_type' in result) {
              failures.push(result)
            } else {
              cases.push(result)
            }
            done += 1
            reportProgress(options.progress, { caseName, done, total: totalCases })
          } finally {
            release()
          }
        }

        await Promise.all(expandedCases.map(runOne))

        // Run report evaluators inside the experiment span — analyses must land
        // on the span's attributes BEFORE it closes so the platform sees them.
        const analyses: ReportAnalysis[] = []
        const reportEvaluatorFailures: EvaluatorFailureRecord[] = []
        const report: EvaluationReport<Inputs, Output, Metadata> = {
          analyses,
          cases,
          failures,
          name: experimentName,
          report_evaluator_failures: reportEvaluatorFailures,
          span_id,
          trace_id,
        }
        if (options.metadata !== undefined) {
          report.experiment_metadata = options.metadata
        }
        for (const re of this.reportEvaluators) {
          const evaluatorName = (re.constructor as { evaluatorName?: string; name: string }).evaluatorName ?? re.constructor.name
          try {
            // eslint-disable-next-line no-await-in-loop -- report evaluators run sequentially to keep analysis ordering deterministic.
            const out = await evalsSpan(
              SPAN_MSG_TEMPLATE_REPORT_EVALUATOR,
              {
                attributes: { evaluator_name: evaluatorName },
                spanName: SPAN_NAME_REPORT_EVALUATOR_LITERAL,
              },
              async () =>
                re.evaluate({
                  cases: [...cases, ...failures],
                  name: experimentName,
                  report,
                  ...(options.metadata !== undefined ? { experimentMetadata: options.metadata } : {}),
                })
            )
            const list = Array.isArray(out) ? out : [out]
            for (const item of list) {
              analyses.push(item)
            }
          } catch (err) {
            reportEvaluatorFailures.push(buildEvaluatorFailureRecord(err, evaluatorName, re.getSpec(), re.evaluatorVersion))
          }
        }

        // Set after-evaluation attributes on the experiment span before it ends.
        const experimentMetadata: Record<string, unknown> = { n_cases: totalCases }
        if (repeat > 1) {
          experimentMetadata['repeat'] = repeat
        }
        if (options.metadata !== undefined) {
          experimentMetadata['metadata'] = options.metadata
        }
        const averages = computeAverages(experimentName, cases)
        experimentMetadata['averages'] = { ...averages, labels: scrubLabelShares(EXPERIMENT_METADATA_KEY, averages.labels) }

        const finalAttrs: Record<string, unknown> = { [EXPERIMENT_METADATA_KEY]: experimentMetadata }
        const passRate = computeAssertionPassRate(cases)
        if (passRate !== null) {
          finalAttrs[ATTR_ASSERTION_PASS_RATE] = passRate
        }
        if (analyses.length > 0) {
          finalAttrs[EXPERIMENT_ANALYSES_KEY] = analyses
        }
        if (reportEvaluatorFailures.length > 0) {
          finalAttrs[EXPERIMENT_REPORT_EVALUATOR_FAILURES_KEY] = reportEvaluatorFailures
        }
        setEvalsSpanAttributes(experimentSpan, finalAttrs)

        return report
      }
    )
  }

  /** JSON-schema description of the dataset file format, suitable for IDE auto-complete. */
  jsonSchema(
    opts: {
      customEvaluators?: readonly EvaluatorClass[]
      customReportEvaluators?: readonly ReportEvaluatorClass[]
      primaryArgKeys?: Readonly<Record<string, string>> | ReadonlyMap<string, string>
    } = {}
  ): JsonSchema {
    return buildDatasetJsonSchema({
      ...(opts.customEvaluators !== undefined ? { customEvaluators: opts.customEvaluators } : {}),
      ...(opts.customReportEvaluators !== undefined ? { customReportEvaluators: opts.customReportEvaluators } : {}),
      ...(opts.primaryArgKeys !== undefined ? { primaryArgKeys: opts.primaryArgKeys } : {}),
    })
  }

  async toFile(filePath: string, opts: ToOptions = {}): Promise<void> {
    if (!hasNodeFs()) {
      throw new Error('Dataset.toFile is only supported on Node, Bun, and Deno (no filesystem in browser/CF Workers)')
    }
    const format: 'json' | 'yaml' = filePath.endsWith('.json') ? 'json' : 'yaml'
    // The schema is written where the caller asked, but the reference recorded inside the
    // dataset is relative whenever it can be, so the file stays readable on another machine.
    const reference = opts.schemaPath === undefined ? undefined : schemaReference(filePath, opts.schemaPath)
    const text = this.toText(format, reference === undefined ? opts : { ...opts, schemaPath: reference })
    const finalText = format === 'yaml' && reference !== undefined ? `# yaml-language-server: $schema=${reference}\n${text}` : text
    await writeTextFile(filePath, finalText)
    if (opts.schemaPath !== undefined) {
      const schemaText = `${JSON.stringify(this.jsonSchema(), null, 2)}\n`
      await writeTextFileIfChanged(resolveSiblingPath(filePath, opts.schemaPath), schemaText)
    }
  }

  toObject(opts?: ToOptions): Record<string, unknown> {
    return datasetToObject(this, opts) as unknown as Record<string, unknown>
  }

  toText(format: 'json' | 'yaml', opts: ToOptions = {}): string {
    const obj = datasetToObject(this, opts)
    if (format === 'json') {
      return JSON.stringify(obj, null, 2)
    }
    return stringifyYaml(obj)
  }
}

function assertUniqueNames(cases: readonly Case[]): void {
  const seen = new Set<string>()
  for (const c of cases) {
    if (c.name === undefined) {
      continue
    }
    if (seen.has(c.name)) {
      throw new Error(`Duplicate case name: ${JSON.stringify(c.name)}`)
    }
    seen.add(c.name)
  }
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function reportProgress(progress: EvaluateOptions['progress'], event: { caseName: string; done: number; total: number }): void {
  if (typeof progress === 'function') {
    // Progress reporting is best effort. A failing callback must not discard the
    // results of cases that already ran, nor skip the report evaluators.
    // The option is declared as returning void, but an async callback is assignable
    // to it, so read the result as unknown and subscribe to any rejection. Otherwise
    // it would surface as an unhandled rejection well after the case completed.
    const callProgress: (progressEvent: typeof event) => unknown = progress
    let outcome: unknown
    try {
      outcome = callProgress(event)
    } catch (error) {
      reportProgressFailure(event, error)
      return
    }
    if (outcome !== undefined && outcome !== null) {
      // Promise.resolve performs the thenable assimilation, so a throwing `then`
      // getter or `then()` becomes a rejection here rather than escaping upward.
      const settled: { catch: (onRejected: (reason: unknown) => void) => unknown } = Promise.resolve(outcome)
      settled.catch((error: unknown) => {
        reportProgressFailure(event, error)
      })
    }
  } else if (progress === true) {
    console.error(`[${event.done.toString()}/${event.total.toString()}] ${escapeControlCharacters(event.caseName)}`)
  }
}

function reportProgressFailure(event: { caseName: string }, error: unknown): void {
  console.error(`[logfire] evaluate() progress callback failed for case ${escapeControlCharacters(event.caseName)}:`, error)
}

async function runOneCase<Inputs, Output, Metadata>(args: {
  caseName: string
  dataset: Dataset<Inputs, Output, Metadata>
  datasetEvaluators: readonly Evaluator<Inputs, Output, Metadata>[]
  lifecycleClass?: CaseLifecycleClass<Inputs, Output, Metadata>
  originalCase: Case<Inputs, Output, Metadata>
  retryEvaluators?: RetryConfig
  retryTask?: RetryConfig
  sourceCaseName?: string
  task: (inputs: Inputs) => Output | Promise<Output>
  taskName: string
}): Promise<ReportCase<Inputs, Output, Metadata> | ReportCaseFailure<Inputs, Output, Metadata>> {
  const { caseName, datasetEvaluators, lifecycleClass, originalCase, retryEvaluators, retryTask, sourceCaseName, task, taskName } = args
  // Constructed inside the case span's try below, not here, so a constructor that throws fails
  // that one case instead of rejecting the whole run. Python instantiates it in the same place
  // (`dataset.py:1135-1137`).
  let lifecycle: CaseLifecycle<Inputs, Output, Metadata> | null = null

  const exporterContextId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

  const caseAttrs: Record<string, unknown> = {
    [ATTR_CASE_NAME]: caseName,
    [ATTR_INPUTS]: originalCase.inputs,
    [ATTR_TASK_NAME]: taskName,
  }
  if (originalCase.metadata !== undefined) {
    caseAttrs[ATTR_METADATA] = originalCase.metadata
  }
  if (originalCase.expectedOutput !== undefined) {
    caseAttrs[ATTR_EXPECTED_OUTPUT] = originalCase.expectedOutput
  }
  if (sourceCaseName !== undefined) {
    caseAttrs[EXPERIMENT_SOURCE_CASE_NAME_KEY] = sourceCaseName
  }

  const totalStart = nowSec()

  return evalsSpan(SPAN_NAME_CASE, { attributes: caseAttrs }, async (caseSpan) => {
    const sctx = caseSpan.spanContext()
    const trace_id = sctx.traceId
    const span_id = sctx.spanId

    const taskRunState: TaskRunState = {
      attributes: {},
      exporterContextId,
      metrics: {},
    }

    const evalsProcessor = getEvalsSpanProcessor()
    evalsProcessor.openBucket(exporterContextId)

    let output: Output
    let taskDuration = 0
    try {
      if (lifecycleClass !== undefined) {
        // eslint-disable-next-line new-cap
        lifecycle = new lifecycleClass(originalCase)
      }
      if (lifecycle?.setup !== undefined) {
        await lifecycle.setup()
      }

      const runTaskOnce = async (): Promise<Output> => {
        return evalsSpan(SPAN_NAME_EXECUTE, { attributes: { task: taskName } }, async (): Promise<Output> => {
          const taskStart = nowSec()
          try {
            return await Promise.resolve(task(originalCase.inputs))
          } finally {
            taskDuration = nowSec() - taskStart
          }
        })
      }

      output = await runWithTaskRun(taskRunState, async () => {
        return evalsProcessor.runWithBucket(exporterContextId, async (): Promise<Output> => {
          if (retryTask !== undefined) {
            return pRetry(runTaskOnce, retryTask)
          }
          return runTaskOnce()
        })
      })
    } catch (err) {
      // Drain bucket so we don't leak even on task failure.
      evalsProcessor.drainBucket(exporterContextId)
      // Still record the exception on the case span — the platform shows it.
      recordException(caseSpan, err)
      const failure = buildCaseFailure(err, {
        caseName,
        inputs: originalCase.inputs,
        span_id,
        trace_id,
        ...(originalCase.expectedOutput !== undefined ? { expectedOutput: originalCase.expectedOutput } : {}),
        ...(originalCase.metadata !== undefined ? { metadata: originalCase.metadata } : {}),
        ...(sourceCaseName !== undefined ? { sourceCaseName } : {}),
      })
      await runLifecycleTeardown(lifecycle, failure, caseSpan)
      return failure
    }

    // Build span tree and auto-extract metrics
    const capturedSpans = evalsProcessor.drainBucket(exporterContextId)
    let spanTree: SpanTree
    if (capturedSpans.length === 0) {
      spanTree = buildSpanTree([], new SpanTreeRecordingError())
    } else {
      spanTree = buildSpanTree(capturedSpans, null)
    }
    extractMetricsFromSpanTree(spanTree, taskRunState.metrics)

    let ctx: EvaluatorContext<Inputs, Output, Metadata> = {
      attributes: taskRunState.attributes,
      duration: taskDuration,
      inputs: originalCase.inputs,
      metrics: taskRunState.metrics,
      name: caseName,
      output,
      spanTree,
    }
    if (originalCase.expectedOutput !== undefined) {
      ctx = { ...ctx, expectedOutput: originalCase.expectedOutput }
    }
    if (originalCase.metadata !== undefined) {
      ctx = { ...ctx, metadata: originalCase.metadata }
    }
    if (lifecycle?.prepareContext !== undefined) {
      try {
        ctx = await lifecycle.prepareContext(ctx)
      } catch (err) {
        recordException(caseSpan, err)
        const failure = buildCaseFailure(err, {
          caseName,
          inputs: originalCase.inputs,
          span_id,
          trace_id,
          ...(originalCase.expectedOutput !== undefined ? { expectedOutput: originalCase.expectedOutput } : {}),
          ...(originalCase.metadata !== undefined ? { metadata: originalCase.metadata } : {}),
          ...(sourceCaseName !== undefined ? { sourceCaseName } : {}),
        })
        await runLifecycleTeardown(lifecycle, failure, caseSpan)
        return failure
      }
    }

    const allEvaluators: Evaluator<Inputs, Output, Metadata>[] = [...originalCase.evaluators, ...datasetEvaluators]
    const evResult = await runEvaluators(allEvaluators, ctx, retryEvaluators)

    const totalDuration = nowSec() - totalStart

    const finalAttrs: Record<string, unknown> = {
      [ATTR_ASSERTIONS]: evResult.assertions,
      [ATTR_ATTRIBUTES]: taskRunState.attributes,
      [ATTR_LABELS]: evResult.labels,
      [ATTR_METRICS]: taskRunState.metrics,
      [ATTR_OUTPUT]: output,
      [ATTR_SCORES]: evResult.scores,
      [ATTR_TASK_DURATION]: taskDuration,
    }
    setEvalsSpanAttributes(caseSpan, finalAttrs)

    const reportCase: ReportCase<Inputs, Output, Metadata> = {
      assertions: evResult.assertions,
      attributes: taskRunState.attributes,
      evaluator_failures: evResult.failures,
      inputs: originalCase.inputs,
      labels: evResult.labels,
      metrics: taskRunState.metrics,
      name: caseName,
      output,
      scores: evResult.scores,
      span_id,
      task_duration: taskDuration,
      total_duration: totalDuration,
      trace_id,
    }
    if (originalCase.expectedOutput !== undefined) {
      reportCase.expected_output = originalCase.expectedOutput
    }
    if (originalCase.metadata !== undefined) {
      reportCase.metadata = originalCase.metadata
    }
    if (sourceCaseName !== undefined) {
      reportCase.source_case_name = sourceCaseName
    }
    await runLifecycleTeardown(lifecycle, reportCase, caseSpan)
    return reportCase
  })
}

function buildCaseFailure<Inputs, Output, Metadata>(
  err: unknown,
  opts: {
    caseName: string
    expectedOutput?: Output
    inputs: Inputs
    metadata?: Metadata
    sourceCaseName?: string
    span_id: null | string
    trace_id: null | string
  }
): ReportCaseFailure<Inputs, Output, Metadata> {
  const isErr = err instanceof Error
  const failure: ReportCaseFailure<Inputs, Output, Metadata> = {
    error_message: isErr ? err.message : String(err),
    error_type: isErr ? err.constructor.name : 'Error',
    inputs: opts.inputs,
    name: opts.caseName,
    span_id: opts.span_id,
    trace_id: opts.trace_id,
  }
  if (isErr && err.stack !== undefined) {
    failure.error_stacktrace = err.stack
  }
  if (opts.expectedOutput !== undefined) {
    failure.expected_output = opts.expectedOutput
  }
  if (opts.metadata !== undefined) {
    failure.metadata = opts.metadata
  }
  if (opts.sourceCaseName !== undefined) {
    failure.source_case_name = opts.sourceCaseName
  }
  return failure
}

function recordException(span: Span, err: unknown): void {
  if (err instanceof Error) {
    span.recordException(err)
  } else {
    span.recordException(String(err))
  }
}

function nowSec(): number {
  return performance.now() / 1000
}

interface DenoTextFileRuntime {
  Deno?: {
    readTextFile?: (path: string) => Promise<string>
    writeTextFile?: (path: string, data: string) => Promise<void>
  }
}

async function readTextFile(filePath: string): Promise<string> {
  const deno = (globalThis as DenoTextFileRuntime).Deno
  if (typeof deno?.readTextFile === 'function') {
    return deno.readTextFile(filePath)
  }
  const fs = await import('node:fs/promises')
  return fs.readFile(filePath, 'utf8')
}

async function writeTextFile(filePath: string, text: string): Promise<void> {
  const deno = (globalThis as DenoTextFileRuntime).Deno
  if (typeof deno?.writeTextFile === 'function') {
    await deno.writeTextFile(filePath, text)
    return
  }
  const fs = await import('node:fs/promises')
  await fs.writeFile(filePath, text, 'utf8')
}

async function writeTextFileIfChanged(filePath: string, text: string): Promise<void> {
  let existing: string | undefined
  try {
    existing = await readTextFile(filePath)
  } catch {
    existing = undefined
  }
  if (existing !== text) {
    await writeTextFile(filePath, text)
  }
}

function fileStem(filePath: string): string {
  const base =
    filePath
      .replace(/[\\/]+$/u, '')
      .split(/[\\/]/u)
      .pop() ?? filePath
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? base : base.slice(0, dot)
}

function resolveSiblingPath(filePath: string, siblingPath: string): string {
  if (isRooted(siblingPath)) {
    return siblingPath
  }
  const { dir, sep } = directoryOf(filePath)
  return dir === '.' ? siblingPath : `${dir}${sep}${siblingPath}`
}

/**
 * The `$schema` value to record inside the dataset. A path under the dataset's own directory
 * becomes relative to it, so a committed dataset does not carry the writer's machine layout.
 * Anything else, including a URL and a path on another drive, is kept as given. Mirrors
 * `Dataset.to_file` in pydantic-evals.
 */
function schemaReference(filePath: string, schemaPath: string): string {
  if (!isRooted(schemaPath)) {
    return schemaPath
  }
  const { dir } = directoryOf(filePath)
  // The dataset path is commonly relative while the schema path was built absolute (a
  // `path.join(cwd, ...)`, a tmpdir), so containment can only be judged with the dataset
  // directory anchored at the working directory. Separators are normalized for the comparison
  // only; the recorded remainder keeps the schema path's own spelling.
  const anchoredDir = isRooted(filePath) ? dir : anchorAtCwd(dir)
  if (anchoredDir === undefined) {
    return schemaPath
  }
  const prefix = `${normalizeSeparators(anchoredDir)}/`
  return normalizeSeparators(schemaPath).startsWith(prefix) ? schemaPath.slice(prefix.length) : schemaPath
}

function normalizeSeparators(path: string): string {
  return path.replaceAll('\\', '/')
}

/** The dataset directory made absolute against the working directory, when one is reachable. */
function anchorAtCwd(dir: string): string | undefined {
  const cwd = workingDirectory()?.replace(/[\\/]+$/u, '')
  if (cwd === undefined) {
    return undefined
  }
  return dir === '.' ? (cwd === '' ? '/' : cwd) : `${cwd}/${dir}`
}

function workingDirectory(): string | undefined {
  const deno = (globalThis as { Deno?: { cwd?: () => string } }).Deno
  if (typeof deno?.cwd === 'function') {
    return deno.cwd()
  }
  const proc = (globalThis as { process?: { cwd?: () => string } }).process
  return typeof proc?.cwd === 'function' ? proc.cwd() : undefined
}

function isRooted(path: string): boolean {
  return /^(?:[a-zA-Z]:[\\/]|[\\/]|[a-zA-Z][a-zA-Z\d+.-]*:)/u.test(path)
}

function directoryOf(filePath: string): { dir: string; sep: string } {
  const trimmed = filePath.replace(/[\\/]+$/u, '')
  const sep = trimmed.includes('\\') ? '\\' : '/'
  const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return { dir: lastSep === -1 ? '.' : trimmed.slice(0, lastSep), sep }
}

async function runLifecycleTeardown<Inputs, Output, Metadata>(
  lifecycle: CaseLifecycle<Inputs, Output, Metadata> | null,
  result: ReportCase<Inputs, Output, Metadata> | ReportCaseFailure<Inputs, Output, Metadata>,
  caseSpan: Span
): Promise<void> {
  if (lifecycle?.teardown === undefined) {
    return
  }
  try {
    await lifecycle.teardown(result)
  } catch (err) {
    if (err instanceof Error) {
      caseSpan.recordException(err)
    } else {
      caseSpan.recordException(String(err))
    }
  }
}
