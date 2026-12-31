import type { Attributes, Exception, SpanOptions } from '@opentelemetry/api'
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import { ATTR_DB_OPERATION_NAME, ATTR_DB_QUERY_TEXT, ATTR_DB_SYSTEM_NAME } from '@opentelemetry/semantic-conventions'
import { isProxyable, wrap } from '../wrap.js'
import type { Overloads } from './common.js'
import { collectAttributes, keyText } from './common.js'

type ExtraAttributeFn = (argArray: any[], result: any) => Attributes

const dbSystem = 'Cloudflare DO'

type DurableObjectCommonOptions = Pick<DurableObjectPutOptions, 'allowConcurrency' | 'allowUnconfirmed' | 'noCache'>
function isDurableObjectCommonOptions(options: any): options is DurableObjectCommonOptions {
  return (
    typeof options === 'object' &&
    options !== null &&
    ('allowConcurrency' in options || 'allowUnconfirmed' in options || 'noCache' in options)
  )
}

/** Applies attributes for common Durable Objects options:
 * `allowConcurrency`, `allowUnconfirmed`, and `noCache`
 */
function applyOptionsAttributes(attrs: Attributes, options: DurableObjectCommonOptions) {
  if ('allowConcurrency' in options) {
    attrs['db.cf.do.allow_concurrency'] = options.allowConcurrency
  }
  if ('allowUnconfirmed' in options) {
    attrs['db.cf.do.allow_unconfirmed'] = options.allowUnconfirmed
  }
  if ('noCache' in options) {
    attrs['db.cf.do.no_cache'] = options.noCache
  }
}

const StorageAttributes: Record<string | symbol, ExtraAttributeFn> = {
  delete(argArray, result: Awaited<ReturnType<Overloads<DurableObjectStorage['delete']>>>) {
    const args = argArray as Parameters<Overloads<DurableObjectStorage['delete']>>
    let attrs: Attributes = {}
    if (Array.isArray(args[0])) {
      const keys = args[0]
      attrs = {
        // todo: Maybe set db.cf.do.keys to the whole array here?
        'db.cf.do.key': keys[0],
        'db.cf.do.number_of_keys': keys.length,
        'db.cf.do.keys_deleted': result,
      }
    } else {
      attrs = {
        'db.cf.do.key': args[0],
        'db.cf.do.success': result,
      }
    }
    if (args[1]) {
      applyOptionsAttributes(attrs, args[1])
    }
    return attrs
  },
  deleteAll(argArray) {
    const args = argArray as Parameters<Overloads<DurableObjectStorage['deleteAll']>>
    const attrs: Attributes = {}
    if (args[0]) {
      applyOptionsAttributes(attrs, args[0])
    }
    return attrs
  },
  get(argArray) {
    const args = argArray as Parameters<Overloads<DurableObjectStorage['get']>>
    let attrs: Attributes = {}
    if (Array.isArray(args[0])) {
      const keys = args[0]
      attrs = {
        // todo: Maybe set db.cf.do.keys to the whole array here?
        'db.cf.do.key': keys[0],
        'db.cf.do.number_of_keys': keys.length,
      }
    } else {
      attrs = {
        'db.cf.do.key': args[0],
      }
    }
    if (args[1]) {
      applyOptionsAttributes(attrs, args[1])
    }
    return attrs
  },
  list(argArray, result: Awaited<ReturnType<Overloads<DurableObjectStorage['list']>>>) {
    const args = argArray as Parameters<Overloads<DurableObjectStorage['list']>>
    const attrs: Attributes = {
      'db.cf.do.number_of_results': result.size,
    }
    if (args[0]) {
      const options = args[0]
      applyOptionsAttributes(attrs, options)
      if ('start' in options) {
        attrs['db.cf.do.start'] = options.start
      }
      if ('startAfter' in options) {
        attrs['db.cf.do.start_after'] = options.startAfter
      }
      if ('end' in options) {
        attrs['db.cf.do.end'] = options.end
      }
      if ('prefix' in options) {
        attrs['db.cf.do.prefix'] = options.prefix
      }
      if ('reverse' in options) {
        attrs['db.cf.do.reverse'] = options.reverse
      }
      if ('limit' in options) {
        attrs['db.cf.do.limit'] = options.limit
      }
    }
    return attrs
  },
  put(argArray) {
    const args = argArray as Parameters<Overloads<DurableObjectStorage['put']>>
    const attrs: Attributes = {}
    // The runtime converts any other key, such as null or an array, to a string.
    if (typeof args[0] !== 'object' || args[0] === null || Array.isArray(args[0])) {
      attrs['db.cf.do.key'] = keyText(args[0])
      if (args[2]) {
        applyOptionsAttributes(attrs, args[2])
      }
    } else {
      const keys = Object.keys(args[0])
      // todo: Maybe set db.cf.do.keys to the whole array here?
      attrs['db.cf.do.key'] = keys[0]
      attrs['db.cf.do.number_of_keys'] = keys.length
      if (isDurableObjectCommonOptions(args[1])) {
        applyOptionsAttributes(attrs, args[1])
      }
    }
    return attrs
  },
  getAlarm(argArray) {
    const args = argArray as Parameters<Overloads<DurableObjectStorage['getAlarm']>>
    const attrs: Attributes = {}
    if (args[0]) {
      applyOptionsAttributes(attrs, args[0])
    }
    return attrs
  },
  setAlarm(argArray) {
    const args = argArray as Parameters<Overloads<DurableObjectStorage['setAlarm']>>
    const attrs: Attributes = {}
    if (args[0] instanceof Date) {
      attrs['db.cf.do.alarm_time'] = args[0].getTime()
    } else {
      attrs['db.cf.do.alarm_time'] = args[0]
    }
    if (args[1]) {
      applyOptionsAttributes(attrs, args[1])
    }
    return attrs
  },
  deleteAlarm(argArray) {
    const args = argArray as Parameters<Overloads<DurableObjectStorage['deleteAlarm']>>
    const attrs: Attributes = {}
    if (args[0]) {
      applyOptionsAttributes(attrs, args[0])
    }
    return attrs
  },
}

function instrumentStorageFn(fn: Function, operation: string) {
  const tracer = trace.getTracer('do_storage')
  const fnHandler: ProxyHandler<any> = {
    apply: (target, thisArg, argArray) => {
      const attributes = {
        [ATTR_DB_SYSTEM_NAME]: dbSystem,
        [ATTR_DB_OPERATION_NAME]: operation,
        ...collectAttributes(() => ({ [ATTR_DB_QUERY_TEXT]: `${operation} ${keyText(argArray[0])}` })),
      }
      const options: SpanOptions = {
        kind: SpanKind.CLIENT,
        attributes: {
          ...attributes,
          operation,
        },
      }
      return tracer.startActiveSpan(`Durable Object Storage ${operation}`, options, (span) => {
        const onResult = (result: unknown) => {
          const extraAttrsFn = StorageAttributes[operation]
          const extraAttrs = extraAttrsFn ? collectAttributes(() => extraAttrsFn(argArray, result)) : {}
          span.setAttributes(extraAttrs)
          span.setAttribute('db.cf.do.has_result', !!result)
          span.end()
          return result
        }
        const onError = (error: unknown): never => {
          try {
            span.recordException(error as Exception)
            span.setStatus({ code: SpanStatusCode.ERROR })
          } finally {
            span.end()
          }
          throw error
        }
        try {
          const result = Reflect.apply(target, thisArg, argArray)
          if (result instanceof Promise) {
            return result.then(onResult).catch(onError)
          }
          return onResult(result)
        } catch (error) {
          return onError(error)
        }
      })
    },
  }
  return wrap(fn, fnHandler)
}

const instrumentedStorages = new WeakMap<DurableObjectStorage, DurableObjectStorage>()

/** Returns the same object for the same storage, because an application may compare or cache by it. */
export function instrumentStorage(storage: DurableObjectStorage): DurableObjectStorage {
  if (!isProxyable(storage)) {
    return storage
  }
  let instrumented = instrumentedStorages.get(storage)
  if (instrumented === undefined) {
    instrumented = proxyStorage(storage)
    instrumentedStorages.set(storage, instrumented)
  }
  return instrumented
}

function proxyStorage(storage: DurableObjectStorage): DurableObjectStorage {
  const members = new Map<string | symbol, { raw: unknown; instrumented: unknown }>()
  const storageHandler: ProxyHandler<DurableObjectStorage> = {
    get: (target, prop, receiver) => {
      const operation = String(prop)
      const fn = Reflect.get(target, prop, receiver)
      let member = members.get(prop)
      if (member === undefined || member.raw !== fn) {
        member = { instrumented: instrumentStorageFn(fn, operation), raw: fn }
        members.set(prop, member)
      }
      return member.instrumented
    },
  }
  return wrap(storage, storageHandler)
}
