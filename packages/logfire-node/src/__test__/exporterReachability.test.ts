/* eslint-disable import/first */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { clearTelemetryEnv } from './loopbackCollector'

const sdkOptions = vi.hoisted((): Record<string, unknown>[] => [])

vi.mock('@opentelemetry/sdk-node', () => ({
  NodeSDK: class {
    constructor(options: Record<string, unknown>) {
      sdkOptions.push(options)
    }
    async shutdown(): Promise<void> {
      return Promise.resolve()
    }
    start(): void {
      return undefined
    }
  },
}))

import { configure, shutdown } from '../index'

/** The class names of what is reachable from `root` through enumerable properties, which is how the Fleet client looks for exporters. */
function reachableClassNames(root: unknown): Set<string> {
  const seen = new Set<unknown>()
  const names = new Set<string>()
  const visit = (value: unknown, depth: number): void => {
    if (typeof value !== 'object' || value === null || seen.has(value) || depth > 8) {
      return
    }
    seen.add(value)
    names.add(value.constructor.name)
    for (const child of Object.values(value)) {
      visit(child, depth + 1)
    }
  }
  visit(root, 0)
  return names
}

describe('exporters of the started SDK', () => {
  beforeEach(() => {
    clearTelemetryEnv()
    sdkOptions.length = 0
  })

  afterEach(async () => {
    await shutdown({ flush: false })
  })

  it.each([
    ['without', undefined],
    ['with', { tail: () => 1 }],
  ])('can be found through the processors and readers %s tail sampling', (_name, sampling) => {
    configure({
      advanced: { baseUrl: 'http://127.0.0.1:1', processHooks: false },
      nodeAutoInstrumentations: {},
      token: 'token',
      ...(sampling === undefined ? {} : { sampling }),
    })

    expect(reachableClassNames(sdkOptions[0]?.['spanProcessors'])).toContain('OTLPTraceExporter')
    expect(reachableClassNames(sdkOptions[0]?.['logRecordProcessors'])).toContain('OTLPLogExporter')
    expect(reachableClassNames(sdkOptions[0]?.['metricReaders'])).toContain('OTLPMetricExporter')
  })
})
