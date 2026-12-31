const reported = new Set<string>()

/**
 * Code that the application supplies for telemetry must not fail its requests. A broken callback
 * usually fails for every span, so each kind of failure is reported once per isolate.
 */
export function reportFailure(what: string, error: unknown): void {
  if (!reported.has(what)) {
    reported.add(what)
    console.error(`Logfire: ${what}. Later failures are not reported.`, error)
  }
}
