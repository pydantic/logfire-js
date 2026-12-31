import { logfireApiConfig } from 'logfire'

/** An error for a diagnostic message: its name, numeric status, and scrubbed message, as the telemetry shows it. */
export function describeError(error: unknown): string {
  try {
    if (error instanceof AggregateError) {
      return `${scrubText(error.message)}: ${error.errors.map(describeError).join('; ')}`
    }
    if (!(error instanceof Error)) {
      return scrubText(String(error))
    }
    const { code } = error as { code?: unknown }
    return `${error.name}${typeof code === 'number' ? ` (${String(code)})` : ''}: ${scrubText(error.message)}`
  } catch {
    return 'an error that cannot be described'
  }
}

function scrubText(text: string): string {
  const [scrubbed] = logfireApiConfig.scrubber.scrubValue(['message'], text)
  return scrubbed
}
