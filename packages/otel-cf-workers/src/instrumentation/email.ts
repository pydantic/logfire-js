import type { Exception, SpanOptions } from '@opentelemetry/api'
import { context as api_context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import type { Initialiser } from '../config'
import { getActiveConfig, setConfig } from '../config'
import { ATTR_FAAS_TRIGGER, ATTR_MESSAGING_DESTINATION_NAME, ATTR_RPC_MESSAGE_ID } from '../semconv.js'
import { wrap } from '../wrap'
import { exportSpans, getHandlerMember, handlerWithReceiver, proxyExecutionContext } from './common'
import { instrumentEnv } from './env'
import type { HeaderCaptureSelector } from './fetch'
import { shouldCaptureHeader } from './fetch'
import { versionAttributes } from './version'

type EmailHandler = EmailExportedHandler
export type EmailHandlerArgs = Parameters<EmailHandler>

export interface EmailHandlerConfig {
  /**
   * Message headers to record as `email.header.<name>` span attributes.
   *
   * @default undefined No headers are captured.
   */
  captureHeaders?: HeaderCaptureSelector
}

export function createEmailHandler(emailFn: EmailHandler, initialiser: Initialiser): EmailHandler {
  const emailHandler: ProxyHandler<EmailHandler> = {
    get: getHandlerMember,
    async apply(target, thisArg, argArray: Parameters<EmailHandler>): Promise<void> {
      const [message, orig_env, orig_ctx] = argArray
      const config = initialiser(orig_env as Record<string, unknown>, message)
      const env = instrumentEnv(orig_env as Record<string, unknown>)
      const { ctx, tracker, waitUntil } = proxyExecutionContext(orig_ctx)
      const context = setConfig(config)

      try {
        const args: EmailHandlerArgs = [message, env, ctx]
        await api_context.with(context, executeEmailHandler, undefined, handlerWithReceiver(target, thisArg), args)
      } finally {
        waitUntil(exportSpans(config, tracker))
      }
    },
  }
  return wrap(emailFn, emailHandler)
}

/**
 * Converts the selected message headers into a record ready to be injected
 * as OpenTelemetry attributes
 *
 * @example
 * ```ts
 * const headers = new Headers({ "Subject": "Hello!", From: "hello@example.com" })
 * headerAttributes({ headers }, ['Subject'])
 * // => {"email.header.subject": "Hello!"}
 * ```
 */
function headerAttributes(message: { headers: Headers }, selector?: HeaderCaptureSelector): Record<string, unknown> {
  return Object.fromEntries(
    [...message.headers]
      .map(([key, value]) => [key.toLowerCase(), value] as const)
      .filter(([key, value]) => shouldCaptureHeader(selector, key, value))
      .map(([key, value]) => [`email.header.${key}`, value] as const)
  )
}

export async function executeEmailHandler(emailFn: EmailHandler, [message, env, ctx]: EmailHandlerArgs): Promise<void> {
  const tracer = trace.getTracer('emailHandler')
  const messageId = message.headers.get('Message-Id')
  const options = {
    attributes: {
      [ATTR_FAAS_TRIGGER]: 'other',
      [ATTR_MESSAGING_DESTINATION_NAME]: message.to,
      ...(messageId !== null ? { [ATTR_RPC_MESSAGE_ID]: messageId } : {}),
    },
    kind: SpanKind.CONSUMER,
  } satisfies SpanOptions
  const captureHeaders = getActiveConfig()?.handlers?.email?.captureHeaders
  Object.assign(options.attributes, headerAttributes(message, captureHeaders), versionAttributes(env))
  const promise = tracer.startActiveSpan(`emailHandler ${message.to}`, options, async (span) => {
    try {
      await emailFn(message, env, ctx)
      span.end()
    } catch (error) {
      span.recordException(error as Exception)
      span.setStatus({ code: SpanStatusCode.ERROR })
      span.end()
      throw error
    }
  })
  return promise
}
