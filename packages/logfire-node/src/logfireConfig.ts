import type { BaggageOptions, JsonSchemaMode, LogFireLevel, MinLevel, SamplingOptions } from 'logfire'
import type { LocalVariablesOptions, VariablesConfigOptions } from 'logfire/vars'

import type { Attributes, DiagLogLevel } from '@opentelemetry/api'
import { diag } from '@opentelemetry/api'
import type { InstrumentationConfigMap } from '@opentelemetry/auto-instrumentations-node'
import type { Instrumentation } from '@opentelemetry/instrumentation'
import type { MetricReader } from '@opentelemetry/sdk-metrics'
import type { IdGenerator, SpanProcessor } from '@opentelemetry/sdk-trace-base'
import * as logfireApi from 'logfire'

import type { ConsoleConfig } from './consoleOptions'
import { resolveConsoleOptions } from './consoleOptions'
import { readLocalProjectCredentials, resolveCredentialsDir } from './credentials'
import type { FleetOptions } from './fleet'
import { start } from './sdk'
import { readOptions, withOwnProperties } from './utils'

export type { ConsoleConfig, ConsoleOptions } from './consoleOptions'

export interface AdvancedLogfireConfigOptions {
  /**
   * The logfire API base URL. Defaults to 'https://logfire-api.pydantic.dev/'
   */
  baseUrl?: string
  /**
   * The generator to use for generating trace IDs. Defaults to ULIDGenerator - https://github.com/ulid/spec.
   */
  idGenerator?: IdGenerator
  /**
   * Whether to send pending spans to Logfire. A pending span is a placeholder sent when a span starts,
   * so the Logfire UI can show spans that are still running. Set to `false` to send only finished spans,
   * which reduces the volume of data sent; spans that are still running then do not show in the Logfire UI
   * until they finish. This does not affect console output.
   *
   * Defaults to the `LOGFIRE_PENDING_SPANS` environment variable, or `true`.
   */
  pendingSpans?: boolean
  /**
   * Whether `configure()` installs process listeners for `beforeExit`, `SIGTERM`, `uncaughtExceptionMonitor`
   * and `unhandledRejection`. They shut the SDK down on exit, and report uncaught errors. On
   * `SIGTERM` they shut the SDK down when no other `SIGTERM` listener exists, and otherwise only flush and leave
   * shutdown to the application.
   *
   * Set to `false` to install none of them, or pass an object to turn off single listeners. A key that is
   * missing from the object means on, so `{ sigterm: false }` leaves only the `SIGTERM` handling to the
   * application and keeps the other three listeners.
   *
   * When the application owns its shutdown, it must call `shutdown()` at the end of its own shutdown, after the
   * last span it records. Without the `unhandledRejection` listener, Node's default applies: an unhandled
   * rejection crashes the process.
   *
   * Each `configure()` call applies its own value, so pass the same value on every call to keep listeners off.
   *
   * Defaults to `true`.
   */
  processHooks?: boolean | ProcessHooksOptions
}

/**
 * Turns single process listeners on or off. A missing key means on.
 */
export interface ProcessHooksOptions {
  /** Shut the SDK down, which flushes pending data, on `beforeExit`. */
  beforeExit?: boolean
  /** Shut the SDK down on `SIGTERM`, then re-raise the signal when no other `SIGTERM` listener exists. */
  sigterm?: boolean
  /** Report an uncaught exception from an `uncaughtExceptionMonitor` listener. Node still crashes. */
  uncaughtException?: boolean
  /**
   * Report an unhandled rejection. The listener also stops Node from crashing on it. When it is off, Node crashes.
   * The `uncaughtException` listener, if on, records the rejection, but the process usually exits before the record
   * is exported.
   */
  unhandledRejection?: boolean
}

export interface CodeSource {
  /**
   * The repository URL for the code e.g. https://github.com/pydantic/logfire
   */
  repository: string
  /**
   * The git revision of the code e.g. branch name, commit hash, tag name etc.
   */
  revision: string
  /**
   * The root path for the source code in the repository.
   *
   * If you run the code from the directory corresponding to the root of the repository, you can leave this blank.
   */
  rootPath?: string
}

export interface MetricsOptions {
  additionalReaders: MetricReader[]
}

export type LogfireToken = string | (() => string | Promise<string>)
export type AuthorizationHeaders = Record<string, string> | (() => Promise<Record<string, string>>)

export interface LogfireConfigOptions {
  /**
   * Additional span processors to be added to the OpenTelemetry SDK
   */
  additionalSpanProcessors?: SpanProcessor[]
  /**
   * API key for Logfire platform APIs, including managed variables.
   * Defaults to the `LOGFIRE_API_KEY` environment variable.
   */
  apiKey?: string
  /**
   * Advanced configuration options
   */
  advanced?: AdvancedLogfireConfigOptions
  /**
   * Active OpenTelemetry baggage keys to copy to Logfire manual spans/logs as span attributes.
   */
  baggage?: BaggageOptions
  /**
   * Settings for the source code of the project.
   */
  codeSource?: CodeSource
  /**
   * Whether to log the spans to the console in addition to sending them to the Logfire API.
   */
  console?: ConsoleConfig
  /**
   * Defines the available internal logging levels for the diagnostic logger.
   */
  diagLogLevel?: DiagLogLevel
  /**
   * Set to false to ignore all incoming context, including trace context and W3C baggage. Outgoing requests still carry both. See [Unintentional Distributed Tracing](https://logfire.pydantic.dev/docs/how-to-guides/distributed-tracing/#unintentional-distributed-tracing) for more information.
   */
  distributedTracing?: boolean
  /**
   * Directory containing `.logfire` project credentials written by `npx logfire init`.
   * Defaults to `LOGFIRE_CREDENTIALS_DIR`, then `.logfire` in the current working directory.
   */
  dataDir?: string
  /**
   * Calls `process.setSourceMapsEnabled(true)`, so Node rewrites stack traces to original source files and lines using
   * the `.map` files shipped beside your built code. This needs no source map upload. Call `configure()` before
   * application modules load: Node reads maps only for files loaded after this. Do not install `source-map-support`
   * alongside. Frames that Node rewrites no longer carry debug IDs. `false` leaves the setting as Node started,
   * including `--enable-source-maps`. Defaults to false.
   */
  enableSourceMaps?: boolean
  /**
   * Whether to manage this SDK from Logfire Fleet: the Fleet policy then applies to everything it sends (sampling,
   * which signals are sent, log levels, redaction and volume limits, the console included). `true` takes the Fleet
   * server from the `OTEL_OPAMP_*` environment variables; a `FleetOptions` gives it in code. Needs the
   * `@pydantic/logfire-fleet-otel` package installed. It never blocks or throws: until Fleet answers, the last policy
   * saved is in force, else the SDK's own settings, and where Fleet can't be joined it warns and the SDK runs
   * unmanaged.
   *
   * Defaults to the `LOGFIRE_FLEET` environment variable, otherwise false.
   */
  fleet?: boolean | FleetOptions
  /**
   * The environment this service is running in, e.g. `staging` or `prod`. Sets the deployment.environment.name resource attribute. Useful for filtering within projects in the Logfire UI.
   * Defaults to the `LOGFIRE_ENVIRONMENT` environment variable.
   */
  environment?: string
  /**
   * Whether to compute fingerprints for errors reported via reportError().
   * Fingerprints enable error grouping in the Logfire backend.
   * Defaults to true for Node.js.
   */
  errorFingerprinting?: boolean
  /**
   * Controls JSON schema metadata for serialized object/array attributes.
   *
   * Defaults to 'rich'. Use 'basic' for legacy broad schemas, or false to omit schema metadata.
   */
  jsonSchema?: JsonSchemaMode
  /**
   * Additional third-party instrumentations to use.
   */
  instrumentations?: Instrumentation[]
  /**
   * Minimum Logfire level to emit for manual log-like spans.
   *
   * Accepts lowercase level names (trace, debug, info, notice, warning, error, fatal)
   * or numeric values from `logfire.Level`. Set to null to disable a previously configured minimum.
   * Defaults to the `LOGFIRE_MIN_LEVEL` environment variable when omitted.
   */
  minLevel?: MinLevel | null
  /**
   * Set to False to disable sending all metrics, or provide a MetricsOptions object to configure metrics, e.g. additional metric readers.
   */
  metrics?: false | MetricsOptions
  /**
   * The node auto instrumentations to use. See [Node Auto Instrumentations](https://opentelemetry.io/docs/languages/js/libraries/#registration) for more information.
   * Logfire sets `maskStatement: true` for `@opentelemetry/instrumentation-mysql2` unless this map sets it.
   */
  nodeAutoInstrumentations?: InstrumentationConfigMap
  /**
   * The otel scope to use for the logfire API. Defaults to 'logfire'.
   */
  otelScope?: string
  /**
   * Additional OpenTelemetry resource attributes for the entity producing telemetry.
   */
  resourceAttributes?: Attributes
  /**
   * Sampling options for controlling which traces are exported.
   * `head` sets a probabilistic sample rate (0.0-1.0) at trace creation time.
   * `tail` provides a callback evaluated on every span to decide whether to keep the trace.
   * Defaults to the `LOGFIRE_TRACE_SAMPLE_RATE` environment variable for head sampling.
   */
  sampling?: SamplingOptions
  /**
   * Options for scrubbing sensitive data. Set to False to disable.
   */
  scrubbing?: false | logfireApi.ScrubbingOptions
  /**
   * Whether to send logs to logfire.dev.
   * Defaults to the `LOGFIRE_SEND_TO_LOGFIRE` environment variable if nonblank, otherwise to `'if-token-present'`.
   */
  sendToLogfire?: 'if-token-present' | boolean
  /**
   * Name of this service.
   * Defaults to the `LOGFIRE_SERVICE_NAME` environment variable, then `OTEL_SERVICE_NAME`.
   */
  serviceName?: string
  /**
   * Version of this service. Source map resolution needs a real per-build value, such as the commit SHA or release tag.
   * Defaults to the `LOGFIRE_SERVICE_VERSION` environment variable, then `OTEL_SERVICE_VERSION`, then the release
   * identifier that `logfire sourcemap inject` stamped into a bundle loaded before `configure()` runs.
   */
  serviceVersion?: string
  /**
   * The project token, or a function returning the Authorization header value for rotating auth.
   * Token functions are resolved by the OpenTelemetry exporter when telemetry is exported.
   * When using a token function, set `advanced.baseUrl` or `LOGFIRE_BASE_URL` because Logfire cannot infer the base URL from the token.
   * Defaults to the `LOGFIRE_TOKEN` environment variable.
   */
  token?: LogfireToken
  /**
   * Managed variables configuration. Omit this to lazily use the remote provider
   * when `apiKey` / `LOGFIRE_API_KEY` is available, pass `false` to disable
   * managed variables, or pass local/remote provider options from `logfire/vars`.
   */
  variables?: VariablesConfigOptions
}

const DEFAULT_OTEL_SCOPE = 'logfire'
const TRACE_ENDPOINT_PATH = 'v1/traces'
const METRIC_ENDPOINT_PATH = 'v1/metrics'
const LOGS_ENDPOINT_PATH = 'v1/logs'
const DEFAULT_AUTO_INSTRUMENTATION_CONFIG: InstrumentationConfigMap = {
  // https://opentelemetry.io/docs/languages/js/libraries/#registration
  // This particular instrumentation creates a lot of noise on startup
  '@opentelemetry/instrumentation-fs': {
    enabled: false,
  },
}

const MYSQL2_INSTRUMENTATION = '@opentelemetry/instrumentation-mysql2'

/**
 * mysql2 can format bound parameter values into `db.query.text`, and the scrubber treats that
 * attribute as safe so SQL text survives. Masking literals keeps parameter values out of it.
 * This default merges into a user-supplied map, unlike the others, so passing any map does not
 * silently turn masking off; an explicit `maskStatement: false` still wins. `undefined` counts as
 * unset, because the instrumentation reads it as `false`.
 */
function resolveNodeAutoInstrumentations(
  config: InstrumentationConfigMap | undefined,
  passedInstances: Instrumentation[]
): InstrumentationConfigMap {
  const passed = withOwnProperties(config ?? DEFAULT_AUTO_INSTRUMENTATION_CONFIG)
  // OpenTelemetry copies the settings of each instrumentation.
  const resolved = Object.fromEntries(
    Object.entries(passed).map(([name, settings]) => [
      name,
      settings && typeof settings === 'object' ? withOwnProperties(settings) : settings,
    ])
  ) as InstrumentationConfigMap
  const mysql2Config = resolved[MYSQL2_INSTRUMENTATION]
  const result = {
    ...resolved,
    [MYSQL2_INSTRUMENTATION]: { ...mysql2Config, maskStatement: mysql2Config?.maskStatement ?? true },
  }
  // Configurable, because several instances can have the same name. Not enumerable, because the automatic set
  // reports every enumerable name that it does not know as an error.
  for (const name of replacedByPassedInstances(config, passedInstances)) {
    Object.defineProperty(result, name, { configurable: true, enumerable: false, value: { enabled: false } })
  }
  return result
}

/** The hooks of a passed instance decide what is recorded for its package, so it is the only one to run. */
function replacedByPassedInstances(config: InstrumentationConfigMap | undefined, passedInstances: Instrumentation[]): string[] {
  const replaced: string[] = []
  for (const instance of passedInstances) {
    const name = instance.instrumentationName
    const automatic = (config as Record<string, { enabled?: boolean } | undefined> | undefined)?.[name]
    if (automatic !== undefined && automatic.enabled !== false) {
      diag.warn(`logfire: the instance of ${name} in instrumentations replaces its nodeAutoInstrumentations configuration`)
    }
    replaced.push(name)
    if (name === MYSQL2_INSTRUMENTATION) {
      const instanceConfig = instance.getConfig() as { maskStatement?: boolean }
      if (instanceConfig.maskStatement === undefined) {
        instance.setConfig({ ...instanceConfig, maskStatement: true } as ReturnType<Instrumentation['getConfig']>)
      }
    }
  }
  return replaced
}

/**
 * Recognise the boolean spellings the Python SDK accepts. `_check_bool` in `config_params.py`
 * lowercases and takes `1`/`true`/`t` and `0`/`false`/`f`, and raises on anything else rather
 * than guessing, because a value nobody recognises is a typo and silently picking a side hides
 * it. An unset variable keeps its previous meaning here.
 */
function parseBooleanEnv(value: string | undefined, name: string): boolean {
  const normalized = value?.trim().toLowerCase()
  if (normalized === undefined || normalized === '') {
    return false
  }
  if (normalized === '1' || normalized === 't' || normalized === 'true') {
    return true
  }
  if (normalized === '0' || normalized === 'f' || normalized === 'false') {
    return false
  }
  throw new Error(`Expected ${name} to be a boolean, got ${JSON.stringify(value)}`)
}

function readNonEmptyEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]
  return value === undefined || value.trim() === '' ? undefined : value
}

function trimNonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === '' ? undefined : trimmed
}

function readServiceNameEnv(env: NodeJS.ProcessEnv): string | undefined {
  return readNonEmptyEnv(env, 'LOGFIRE_SERVICE_NAME') ?? readNonEmptyEnv(env, 'OTEL_SERVICE_NAME')
}

function readServiceVersionEnv(env: NodeJS.ProcessEnv): string | undefined {
  return readNonEmptyEnv(env, 'LOGFIRE_SERVICE_VERSION') ?? readNonEmptyEnv(env, 'OTEL_SERVICE_VERSION')
}

export interface LogfireConfig {
  additionalSpanProcessors: SpanProcessor[]
  fleet: FleetOptions | undefined
  apiKey: string | undefined
  authorizationHeaders: AuthorizationHeaders
  baggage: BaggageOptions
  baseUrl: string
  codeSource: CodeSource | undefined
  console: ConsoleConfig | undefined
  deploymentEnvironment: string | undefined
  diagLogLevel?: DiagLogLevel
  distributedTracing: boolean
  dataDir: string
  pendingSpans: boolean
  processHooks: Required<ProcessHooksOptions>
  idGenerator: IdGenerator
  instrumentations: Instrumentation[]
  jsonSchema: JsonSchemaMode
  logsExporterUrl: string
  metricExporterUrl: string
  metrics: false | MetricsOptions | undefined
  minLevel: LogFireLevel | undefined
  nodeAutoInstrumentations: InstrumentationConfigMap
  otelScope: string
  resourceAttributes: Attributes
  sampling: SamplingOptions | undefined
  sendToLogfire: boolean
  serviceName: string | undefined
  serviceVersion: string | undefined
  token: LogfireToken | undefined
  traceExporterUrl: string
  variables: VariablesConfigOptions
  variablesBaseUrl: string | undefined
}

const DEFAULT_LOGFIRE_CONFIG: LogfireConfig = {
  additionalSpanProcessors: [],
  fleet: undefined,
  apiKey: undefined,
  authorizationHeaders: {},
  baggage: {
    spanAttributes: [],
  },
  baseUrl: '',
  codeSource: undefined,
  console: false,
  deploymentEnvironment: undefined,
  distributedTracing: true,
  dataDir: '.logfire',
  pendingSpans: true,
  processHooks: resolveProcessHooks(true),
  idGenerator: new logfireApi.ULIDGenerator(),
  instrumentations: [],
  jsonSchema: 'rich',
  logsExporterUrl: '',
  metricExporterUrl: '',
  metrics: undefined,
  minLevel: undefined,
  nodeAutoInstrumentations: DEFAULT_AUTO_INSTRUMENTATION_CONFIG,
  otelScope: DEFAULT_OTEL_SCOPE,
  resourceAttributes: {},
  sampling: undefined,
  sendToLogfire: false,
  serviceName: readServiceNameEnv(process.env),
  serviceVersion: readServiceVersionEnv(process.env),
  token: '',
  traceExporterUrl: '',
  variables: undefined,
  variablesBaseUrl: undefined,
}

export const logfireConfig: LogfireConfig = DEFAULT_LOGFIRE_CONFIG

// The type makes the list complete.
const OPTION_NAMES = Object.keys({
  additionalSpanProcessors: true,
  apiKey: true,
  advanced: true,
  baggage: true,
  codeSource: true,
  console: true,
  diagLogLevel: true,
  distributedTracing: true,
  dataDir: true,
  enableSourceMaps: true,
  fleet: true,
  environment: true,
  errorFingerprinting: true,
  jsonSchema: true,
  instrumentations: true,
  minLevel: true,
  metrics: true,
  nodeAutoInstrumentations: true,
  otelScope: true,
  resourceAttributes: true,
  sampling: true,
  scrubbing: true,
  sendToLogfire: true,
  serviceName: true,
  serviceVersion: true,
  token: true,
  variables: true,
} satisfies Record<keyof LogfireConfigOptions, true>) as (keyof LogfireConfigOptions)[]

type OptionNames<T> = Record<T extends unknown ? keyof T : never, true>
type VariablesOptions = Exclude<VariablesConfigOptions, false | undefined>

const FLEET_OPTION_NAMES = Object.keys({
  client: true,
  endpoint: true,
  headers: true,
  heartbeatIntervalMs: true,
  stateDir: true,
} satisfies OptionNames<FleetOptions>) as (keyof FleetOptions)[]
const SAMPLING_OPTION_NAMES = Object.keys({ head: true, tail: true } satisfies OptionNames<SamplingOptions>) as (keyof SamplingOptions)[]
const SCRUBBING_OPTION_NAMES = Object.keys({
  callback: true,
  extraPatterns: true,
  safeKeyPrefixes: true,
  safeKeys: true,
} satisfies OptionNames<logfireApi.ScrubbingOptions>) as (keyof logfireApi.ScrubbingOptions)[]
const VARIABLES_OPTION_NAMES = Object.keys({
  apiKey: true,
  baseUrl: true,
  blockBeforeFirstResolve: true,
  config: true,
  fetch: true,
  includeBaggageInContext: true,
  includeResourceAttributesInContext: true,
  instrument: true,
  polling: true,
  pollingInterval: true,
  sse: true,
  templateMismatchPolicy: true,
  timeoutMs: true,
} satisfies OptionNames<VariablesOptions>) as (keyof VariablesOptions)[]

export function configure(config: LogfireConfigOptions = {}): void {
  const {
    baggage,
    errorFingerprinting,
    jsonSchema,
    minLevel,
    otelScope,
    sampling,
    scrubbing: passedScrubbing,
    ...cnf
  } = readOptions(config, OPTION_NAMES)
  const scrubbing =
    passedScrubbing === undefined || passedScrubbing === false ? passedScrubbing : readOptions(passedScrubbing, SCRUBBING_OPTION_NAMES)

  const env = process.env
  const envMinLevel = readNonEmptyEnv(env, 'LOGFIRE_MIN_LEVEL')
  const console = 'console' in cnf ? cnf.console : parseBooleanEnv(env['LOGFIRE_CONSOLE'], 'LOGFIRE_CONSOLE')
  // A blank code token counts as unset, like a blank LOGFIRE_TOKEN, so it falls back to the env and local credentials.
  const codeToken = typeof cnf.token === 'string' ? trimNonEmpty(cnf.token) : cnf.token
  const usesLocalCredentials = codeToken === undefined && readNonEmptyEnv(env, 'LOGFIRE_TOKEN') === undefined

  resolveConsoleOptions(console)

  if (
    baggage !== undefined ||
    errorFingerprinting !== undefined ||
    jsonSchema !== undefined ||
    minLevel !== undefined ||
    envMinLevel !== undefined ||
    otelScope !== undefined ||
    scrubbing !== undefined
  ) {
    const apiConfig: logfireApi.LogfireApiConfigOptions = {}
    let minLevelSource: 'code' | 'env' | undefined
    if (baggage !== undefined) {
      apiConfig.baggage = baggage
    }
    if (errorFingerprinting !== undefined) {
      apiConfig.errorFingerprinting = errorFingerprinting
    }
    if (jsonSchema !== undefined) {
      apiConfig.jsonSchema = jsonSchema
    }
    if (otelScope !== undefined) {
      apiConfig.otelScope = otelScope
    }
    if (minLevel !== undefined) {
      apiConfig.minLevel = minLevel
      minLevelSource = 'code'
    } else if (envMinLevel !== undefined) {
      apiConfig.minLevel = envMinLevel as MinLevel
      minLevelSource = 'env'
    }
    if (scrubbing !== undefined) {
      apiConfig.scrubbing = scrubbing
    }
    const minLevelUpdated = configureSharedApi(apiConfig, minLevelSource)
    if (minLevelUpdated) {
      logfireConfig.minLevel = logfireApi.logfireApiConfig.minLevel
    }
  }

  const envToken = readNonEmptyEnv(env, 'LOGFIRE_TOKEN')
  const dataDir = resolveCredentialsDir(cnf.dataDir, env)
  const localCredentials = usesLocalCredentials && cnf.sendToLogfire !== false ? readLocalProjectCredentials(dataDir) : undefined
  const token = codeToken ?? envToken?.trim() ?? localCredentials?.token.trim()
  const variables = ownVariablesOptions(cnf.variables)
  const remoteVariables = variables !== undefined && variables !== false && !hasLocalConfig(variables) ? variables : undefined
  const apiKey = trimNonEmpty(remoteVariables?.apiKey) ?? trimNonEmpty(cnf.apiKey) ?? trimNonEmpty(env['LOGFIRE_API_KEY'])
  const sendToLogfire = resolveSendToLogfire(cnf.sendToLogfire, token)
  const baseUrl = resolveBaseUrl(env, cnf.advanced?.baseUrl, token, sendToLogfire, localCredentials?.logfire_api_url)
  const deploymentEnvironment = cnf.environment ?? readNonEmptyEnv(env, 'LOGFIRE_ENVIRONMENT')
  const serviceName = cnf.serviceName ?? readServiceNameEnv(env)
  const serviceVersion = cnf.serviceVersion ?? readServiceVersionEnv(env) ?? logfireApi.readInjectedRelease()
  const passedBaseUrl = trimNonEmpty(cnf.advanced?.baseUrl)
  const variablesHost = passedBaseUrl ?? trimNonEmpty(env['LOGFIRE_BASE_URL'])
  const fetchesVariables = apiKey !== undefined && variables !== false && (variables === undefined || remoteVariables !== undefined)
  // Managed variables work with sending turned off too, and their API key belongs to the host of the project.
  const variablesCredentials =
    localCredentials ??
    (usesLocalCredentials && fetchesVariables && variablesHost === undefined && trimNonEmpty(remoteVariables?.baseUrl) === undefined
      ? readLocalProjectCredentials(dataDir)
      : undefined)
  const variablesBaseUrl =
    trimNonEmpty(remoteVariables?.baseUrl) ??
    (apiKey !== undefined
      ? logfireApi.resolveBaseUrl(env, variablesHost ?? selfHostedUrl(variablesCredentials?.logfire_api_url), apiKey)
      : passedBaseUrl)
  if (remoteVariables !== undefined && apiKey === undefined) {
    throw new Error('Remote variables require an API key. Set LOGFIRE_API_KEY or pass apiKey to configure().')
  }

  const fleet = cnf.fleet ?? parseBooleanEnv(env['LOGFIRE_FLEET'], 'LOGFIRE_FLEET')

  Object.assign(logfireConfig, {
    additionalSpanProcessors: cnf.additionalSpanProcessors ?? [],
    fleet: fleet === true ? {} : fleet === false ? undefined : readOptions(fleet, FLEET_OPTION_NAMES),
    apiKey,
    authorizationHeaders: resolveAuthorizationHeaders(token),
    baggage: baggage !== undefined ? { spanAttributes: [...(baggage.spanAttributes ?? [])] } : logfireConfig.baggage,
    baseUrl,
    codeSource: cnf.codeSource,
    console,
    dataDir,
    deploymentEnvironment,
    diagLogLevel: cnf.diagLogLevel,
    distributedTracing: resolveDistributedTracing(cnf.distributedTracing),
    idGenerator: cnf.advanced?.idGenerator ?? new logfireApi.ULIDGenerator(),
    pendingSpans: resolvePendingSpans(cnf.advanced?.pendingSpans),
    processHooks: resolveProcessHooks(cnf.advanced?.processHooks ?? true),
    instrumentations: (cnf.instrumentations ?? []).flat(),
    jsonSchema: jsonSchema ?? logfireConfig.jsonSchema,
    logsExporterUrl: `${baseUrl}/${LOGS_ENDPOINT_PATH}`,
    metricExporterUrl: `${baseUrl}/${METRIC_ENDPOINT_PATH}`,
    metrics: cnf.metrics,
    minLevel: logfireConfig.minLevel,
    nodeAutoInstrumentations: resolveNodeAutoInstrumentations(cnf.nodeAutoInstrumentations, (cnf.instrumentations ?? []).flat()),
    resourceAttributes: cnf.resourceAttributes ?? {},
    sampling: resolveSampling(sampling && readOptions(sampling, SAMPLING_OPTION_NAMES)),
    sendToLogfire,
    serviceName,
    serviceVersion,
    token,
    traceExporterUrl: `${baseUrl}/${TRACE_ENDPOINT_PATH}`,
    variables: withoutBlankBaseUrl(variables),
    variablesBaseUrl,
  })

  if (cnf.enableSourceMaps === true) {
    process.setSourceMapsEnabled(true)
  }

  start()
}

/** An undefined `config` counts as absent, as it does for the variables runtime, which then fetches remotely. */
function hasLocalConfig(variables: Exclude<VariablesConfigOptions, false | undefined>): variables is LocalVariablesOptions {
  return 'config' in variables && (variables as { config?: unknown }).config !== undefined
}

function ownVariablesOptions(variables: VariablesConfigOptions): VariablesConfigOptions {
  return variables === undefined || variables === false ? variables : readOptions(variables, VARIABLES_OPTION_NAMES)
}

/** The variables runtime uses the resolved URL only when the options have none. */
function withoutBlankBaseUrl(variables: VariablesConfigOptions): VariablesConfigOptions {
  if (variables === undefined || variables === false || !('baseUrl' in variables) || trimNonEmpty(variables.baseUrl) !== undefined) {
    return variables
  }
  const { baseUrl: _blank, ...rest } = variables
  return rest
}

function configureSharedApi(apiConfig: logfireApi.LogfireApiConfigOptions, minLevelSource: 'code' | 'env' | undefined): boolean {
  try {
    logfireApi.configureLogfireApi(apiConfig)
    return minLevelSource !== undefined
  } catch (error) {
    if (minLevelSource !== 'env') {
      throw error
    }

    console.warn(`Invalid LOGFIRE_MIN_LEVEL value "${String(apiConfig.minLevel)}" ignored.`)
    const fallbackApiConfig = { ...apiConfig }
    delete fallbackApiConfig.minLevel
    if (Object.keys(fallbackApiConfig).length > 0) {
      logfireApi.configureLogfireApi(fallbackApiConfig)
    }
    return false
  }
}

/**
 * Same policy as `parseBooleanEnv`: a value nobody recognises is a typo, and silently dropping
 * it turned head sampling off — `-1` asked for no traces and delivered all of them. Python's
 * `TRACE_SAMPLE_RATE` runs `float(value)`, which raises on `10%` and `0.1x` alike; `Number`
 * matches that where `parseFloat` accepted the truncated prefix.
 */
function resolveSampling(option: SamplingOptions | undefined): SamplingOptions | undefined {
  if (option) {
    if (option.head !== undefined && !(option.head >= 0 && option.head <= 1)) {
      throw new Error(`Expected sampling.head to be a number between 0 and 1, got ${String(option.head)}`)
    }
    return option
  }
  const envRate = process.env['LOGFIRE_TRACE_SAMPLE_RATE']?.trim()
  if (envRate === undefined || envRate === '') {
    return undefined
  }
  const rate = Number(envRate)
  if (Number.isNaN(rate) || rate < 0 || rate > 1) {
    throw new Error(
      `Expected LOGFIRE_TRACE_SAMPLE_RATE to be a number between 0 and 1, got ${JSON.stringify(process.env['LOGFIRE_TRACE_SAMPLE_RATE'])}`
    )
  }
  return { head: rate }
}

function resolveSendToLogfire(option: LogfireConfigOptions['sendToLogfire'], token: LogfireToken | undefined): boolean {
  if (typeof token === 'function') {
    return logfireApi.resolveSendToLogfire(process.env, option, '__logfire_token_provider__')
  }
  return logfireApi.resolveSendToLogfire(process.env, option, token)
}

function resolveBaseUrl(
  env: NodeJS.ProcessEnv,
  passedUrl: string | undefined,
  token: LogfireToken | undefined,
  sendToLogfire: boolean,
  localCredentialsBaseUrl: string | undefined
): string {
  if (!sendToLogfire) {
    return ''
  }
  const configuredBaseUrl = trimNonEmpty(passedUrl) ?? trimNonEmpty(env['LOGFIRE_BASE_URL'])
  if (typeof token === 'function') {
    if (configuredBaseUrl === undefined || configuredBaseUrl === '') {
      throw new Error('advanced.baseUrl or LOGFIRE_BASE_URL is required when token is a function.')
    }
    return removeTrailingSlash(configuredBaseUrl)
  }
  if (token === undefined || token === '') {
    return ''
  }
  const baseUrl = configuredBaseUrl ?? localCredentialsBaseUrl?.trim()
  if (baseUrl !== undefined && baseUrl !== '') {
    return removeTrailingSlash(baseUrl)
  }
  return logfireApi.resolveBaseUrl(env, undefined, token)
}

/**
 * The credentials-file URL for an API key. Not a cloud one: an API key names its own cloud region, which need
 * not be the region of the linked project.
 */
function selfHostedUrl(credentialsUrl: string | undefined): string | undefined {
  const url = trimNonEmpty(credentialsUrl)
  if (url === undefined || !URL.canParse(url) || /(^|\.)pydantic\.(dev|info)$/u.test(new URL(url).hostname)) {
    return undefined
  }
  return url
}

function removeTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url
}

function resolveAuthorizationHeaders(token: LogfireToken | undefined): AuthorizationHeaders {
  if (typeof token === 'function') {
    return async () => ({
      Authorization: (await token()).trim(),
    })
  }
  return {
    Authorization: token ?? '',
  }
}

function resolveDistributedTracing(option: LogfireConfigOptions['distributedTracing']): boolean {
  if (option !== undefined) {
    return option
  }
  const envDistributedTracing = readNonEmptyEnv(process.env, 'LOGFIRE_DISTRIBUTED_TRACING')
  if (envDistributedTracing !== undefined) {
    return parseBooleanEnv(envDistributedTracing, 'LOGFIRE_DISTRIBUTED_TRACING')
  }
  return true
}

function resolvePendingSpans(option: AdvancedLogfireConfigOptions['pendingSpans']): boolean {
  if (option !== undefined) {
    return option
  }
  const envPendingSpans = readNonEmptyEnv(process.env, 'LOGFIRE_PENDING_SPANS')
  if (envPendingSpans !== undefined) {
    return parseBooleanEnv(envPendingSpans, 'LOGFIRE_PENDING_SPANS')
  }
  return true
}

function resolveProcessHooks(option: boolean | ProcessHooksOptions): Required<ProcessHooksOptions> {
  if (typeof option === 'boolean') {
    return { beforeExit: option, sigterm: option, uncaughtException: option, unhandledRejection: option }
  }
  return {
    beforeExit: option.beforeExit ?? true,
    sigterm: option.sigterm ?? true,
    uncaughtException: option.uncaughtException ?? true,
    unhandledRejection: option.unhandledRejection ?? true,
  }
}
