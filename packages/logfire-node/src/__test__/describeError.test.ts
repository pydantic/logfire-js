import { configureLogfireApi } from 'logfire'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import { describeError } from '../describeError'

describe('describeError', () => {
  afterEach(() => {
    configureLogfireApi({ scrubbing: {} })
  })

  it('keeps the name and status of an error whose message is scrubbed', () => {
    const error = Object.assign(new Error('Unauthorized'), { code: 401, data: 'token=hunter2', name: 'OTLPExporterError' })

    expect(describeError(error)).toBe("OTLPExporterError (401): [Scrubbed due to 'auth']")
  })

  it('describes every part of an AggregateError', () => {
    expect(describeError(new AggregateError([new TypeError('a'), 'b'], 'shutdown failed'))).toBe('shutdown failed: TypeError: a; b')
  })

  it('does not throw for a value that cannot be read', () => {
    const value = {
      toString() {
        throw new Error('no')
      },
    }

    expect(describeError(value)).toBe('an error that cannot be described')
  })
})
