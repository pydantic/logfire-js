import { record } from '@rrweb/record'

import { LogfireAttributeScrubber } from '../../logfire-api/src/AttributeScrubber'
import { rewriteCssDeclarationValue, rewriteCssParts, rewriteCssUrls, rewriteInlineStyle } from './cssImageUrls'
import type { CssUrlRules } from './cssImageUrls'
import { FORM_VALUE_ATTRIBUTES, isChoiceControl, maskFormValue, omitChoiceState } from './formPrivacy'
import type { FormElement } from './formPrivacy'
import {
  MAX_URL_LENGTH,
  cleanStylesheetUrl,
  cssElementReference,
  mayReferenceCssUrl,
  redactPageReference,
  redactSrcset,
  redactUrl,
} from './privacy'
import type { UrlTransform } from './privacy'
import { sanitizeCustomEvent } from './replayText'
import { markSdkInternalError } from './sdkInternalError'
import { EventType, IncrementalSource } from './types'
import type { RrwebEvent, SessionReplayConfig } from './types'

// rrweb stores an iframe `src` as `rr_src` when it does not record the frame's document.
const URL_ATTRIBUTE_NAMES = new Set(['action', 'background', 'cite', 'data', 'formaction', 'href', 'poster', 'rr_src', 'src', 'xlink:href'])
const SRCSET_ATTRIBUTE_NAMES = new Set(['imagesrcset', 'srcset'])
// SVG `<use>` and anchors point at elements of the same document through these attributes.
const ELEMENT_REFERENCE_ATTRIBUTE_NAMES = new Set(['href', 'xlink:href'])
const TEXT_ATTRIBUTE_NAMES = new Set([
  'alt',
  'aria-description',
  'aria-label',
  'aria-placeholder',
  'aria-roledescription',
  'aria-valuetext',
  'content',
  'label',
  'placeholder',
  'title',
])
// rrweb leaves these meta elements out of a snapshot, but only by the attributes that they have when it
// records them, and it records later changes of every element that a script adds.
const OMITTED_META_NAME_PATTERN =
  /^description|keywords$|^(?:og|twitter):|^(?:pinterest|robots|googlebot|bingbot|author|generator|framework|publisher|progid|application-name|msapplication-tile(?:image|color)|google-site-verification|yandex-verification|csrf-token|p:domain_verify|verify-v1|verification|shopify-checkout-api-token)$/u
const OMITTED_META_PROPERTY_PATTERN = /^(?:og|twitter|fb|article|product):/u
// Other link relations, such as `icon` and `prefetch`, can load an image.
const NON_IMAGE_LINK_RELATIONS = new Set([
  'alternate',
  'author',
  'canonical',
  'dns-prefetch',
  'help',
  'license',
  'manifest',
  'modulepreload',
  'next',
  'pingback',
  'preconnect',
  'prev',
  'search',
  'stylesheet',
])
// UI libraries and themes select styles through these attributes, so masking them would make
// playback show a different state or theme than the user saw.
const UI_STATE_DATA_ATTRIBUTE_NAMES = new Set([
  'data-active',
  'data-align',
  'data-bs-theme',
  'data-checked',
  'data-disabled',
  'data-headlessui-state',
  'data-highlighted',
  'data-orientation',
  'data-placement',
  'data-popper-placement',
  'data-selected',
  'data-side',
  'data-size',
  'data-slot',
  'data-state',
  'data-theme',
  'data-variant',
])
// Flag values such as `data-expanded="true"` carry no personal data and are matched by selectors.
const FLAG_DATA_ATTRIBUTE_VALUES = new Set(['', 'false', 'true'])
// Attributes that only ever load an image, whatever element carries them.
const IMAGE_ONLY_ATTRIBUTE_NAMES = new Set(['background', 'imagesrcset', 'poster', 'srcset'])
// A 1x1 gray PNG for an image whose natural size is not known yet. It stretches to whatever size the
// element's attributes and CSS give it, and stays a single pixel when nothing sizes it, like an image
// that has not loaded. A `data:` URL loads nothing from the network during playback.
export const MASKED_IMAGE_SOURCE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mO4cuUGAAUAAoG6haGKAAAAAElFTkSuQmCC'

/**
 * A gray placeholder with the natural size of the image it replaces. Playback then lays it out as
 * the page laid out the image: authored `width` and `height`, CSS, and later changes to either still
 * resize it, which fixed inline sizes would prevent.
 */
export function sizedImagePlaceholder(width: number, height: number): string {
  const w = String(width)
  const h = String(height)
  return `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='${w}' height='${h}' viewBox='0 0 ${w} ${h}' preserveAspectRatio='none'%3E%3Crect width='100%25' height='100%25' fill='%23d4d4d8'/%3E%3C/svg%3E`
}

function imagePlaceholder(image: HTMLImageElement): string {
  try {
    return image.complete && image.naturalWidth > 0 && image.naturalHeight > 0
      ? sizedImagePlaceholder(image.naturalWidth, image.naturalHeight)
      : MASKED_IMAGE_SOURCE
  } catch {
    return MASKED_IMAGE_SOURCE
  }
}
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'
// rrweb's serialized node types for an element and a text node.
const SERIALIZED_DOCUMENT_NODE_TYPE = 0
const SERIALIZED_ELEMENT_NODE_TYPE = 2
const SERIALIZED_TEXT_NODE_TYPE = 3
const DOCUMENT_NODE_TYPE = 9
// rrweb records stylesheet text that a script adds or changes through the CSSOM in these events.
const STYLESHEET_SOURCES = new Set<unknown>([
  IncrementalSource.StyleSheetRule,
  IncrementalSource.StyleDeclaration,
  IncrementalSource.AdoptedStyleSheet,
])
// One inaccessible node can make rrweb throw on every mutation, so each distinct message is reported
// once, and a page that keeps producing new messages stops being reported after this many.
const MAX_REPORTED_RECORDER_ERRORS = 10
const SNAPSHOT_RETRY_MIN_MS = 1_000
const SNAPSHOT_RETRY_MAX_MS = 60_000
// Include hidden inputs and choice controls omitted from rrweb's default map.
const MASK_ALL_INPUT_OPTIONS = {
  checkbox: true,
  color: true,
  date: true,
  'datetime-local': true,
  email: true,
  hidden: true,
  month: true,
  number: true,
  password: true,
  radio: true,
  range: true,
  search: true,
  select: true,
  tel: true,
  text: true,
  textarea: true,
  time: true,
  url: true,
  week: true,
}
type RrwebRecordOptions = NonNullable<Parameters<typeof record<RrwebEvent>>[0]>

export interface RecorderHandle {
  stop(): void
  addCustomEvent(tag: string, payload: unknown): void
  takeFullSnapshot(): void
}

export interface RecorderOptions {
  emit: (event: RrwebEvent) => void
  beforeUserActivity?: () => void
  maskAllText: boolean
  maskAllInputs: boolean
  /** Replace image sources with a placeholder. Defaults to false. */
  maskAllImages?: boolean
  maskTextSelector?: string
  blockSelector?: string
  checkoutEveryNms?: number
  scrubber?: SessionReplayConfig['scrubber']
  redactUrlPatterns: RegExp[]
  transformUrl?: UrlTransform | undefined
  onError?: ((error: unknown) => void) | undefined
}

interface SanitizeOptions {
  scrubber: NonNullable<SessionReplayConfig['scrubber']>
  maskInputs: boolean
  maskTextAttributes: boolean
  maskImages: boolean
  patterns: RegExp[]
  transformUrl: UrlTransform | undefined
  /** The live node that rrweb recorded under a serialized id. */
  findNode: (id: number) => Node | undefined
  /** Whether the recording holds an element with this `id`, so a reference to it reveals nothing new. */
  recordsElementId: (elementId: string) => boolean
  /** Send a sized placeholder for a masked image once it loads. */
  sizeOnLoad: (image: HTMLImageElement) => void
  /** Whether the text selector or the `rr-mask` class covers an element or one of its ancestors. */
  masksTextIn: (element: Element) => boolean
  /** The page address, read once per event, because the browser builds it again for every read. */
  pageUrl: string
  baseUrls: BaseUrls
  stylesheetRules: CssUrlRules
  /** The rules that find an inline style holding a URL, which is then removed whole. */
  inlineStyleRules: CssUrlRules
  /** The rewritten text nodes of each `<style>` that the current event records, read once per event. */
  styleTexts: Map<Node, Map<Node, string | undefined>>
}

interface ElementContext extends FormElement {
  isSVG: boolean
  /** Whether the attributes describe a whole serialized element rather than an attribute mutation. */
  serialized: boolean
}

export function startRecording(options: RecorderOptions): RecorderHandle {
  const beforeUserActivity = () => {
    options.beforeUserActivity?.()
  }
  const pageReference = (url: string): string | undefined =>
    cssElementReference(url, options.redactUrlPatterns, sanitizeOptions.pageUrl, options.transformUrl, sanitizeOptions.recordsElementId)
  const maskRules: CssUrlRules = { elementReference: pageReference, placeholder: MASKED_IMAGE_SOURCE }
  const redactsUrls = options.redactUrlPatterns.length > 0 || options.transformUrl !== undefined
  const cleanUrl = (url: string): string =>
    cleanStylesheetUrl(url, options.redactUrlPatterns, sanitizeOptions.pageUrl, options.transformUrl, () => sanitizeOptions.baseUrls.read())
  const stylesheetRules: CssUrlRules = {
    ...maskRules,
    ...(options.maskAllImages === true ? {} : { placeholder: undefined }),
    // Without this, a few short URLs in a stylesheet of a page with a long address make a large event.
    ...(redactsUrls || options.maskAllImages === true ? {} : { onlyLongerThan: MAX_URL_LENGTH }),
    cleanUrl,
  }
  const sanitizeOptions: SanitizeOptions = {
    scrubber: options.scrubber ?? new LogfireAttributeScrubber(),
    maskInputs: options.maskAllInputs,
    maskTextAttributes: options.maskAllText,
    maskImages: options.maskAllImages ?? false,
    patterns: options.redactUrlPatterns,
    transformUrl: options.transformUrl,
    findNode: (id) => {
      try {
        return record.mirror.getNode(id) ?? undefined
      } catch {
        return undefined
      }
    },
    recordsElementId: (elementId) => {
      try {
        const target = document.getElementById(elementId)
        if (target === null || isBlockedElement(target, options.blockSelector)) {
          return false
        }
        // rrweb keeps metadata with a negative id for a node that slimDOM leaves out, such as a
        // script, and keeps the metadata of a node it no longer records, such as one moved into
        // blocked content. A blocked element is recorded with only its size, in `rr_width`. The
        // metadata keeps the attributes from when the node was recorded, so an `id` set later is
        // not checked against it.
        const meta = record.mirror.getMeta(target)
        return (
          meta !== null &&
          meta.id >= 0 &&
          record.mirror.getNode(meta.id) === target &&
          'attributes' in meta &&
          !('rr_width' in meta.attributes)
        )
      } catch {
        return false
      }
    },
    sizeOnLoad: (image) => {
      sizeOnLoad(image)
    },
    masksTextIn: (element) => {
      try {
        const selector = options.maskTextSelector
        return element.closest('.rr-mask') !== null || (selector !== undefined && selector !== '' && element.closest(selector) !== null)
      } catch {
        return true
      }
    },
    pageUrl: '',
    baseUrls: new BaseUrls(),
    stylesheetRules,
    inlineStyleRules: maskRules,
    styleTexts: new Map(),
  }
  // A masked image that loads after it was recorded, such as a lazy image or one a script adds, has
  // no natural size until then. Its sized placeholder reaches playback as a `src` mutation on load.
  const pendingImages = new Map<HTMLImageElement, () => void>()
  let recording = true
  const sizeOnLoad = (image: HTMLImageElement): void => {
    if (pendingImages.has(image)) {
      return
    }
    const finish = (event: Event): void => {
      image.removeEventListener('load', finish)
      image.removeEventListener('error', finish)
      pendingImages.delete(image)
      if (recording && event.type === 'load') {
        emitImageSource(image)
      }
    }
    image.addEventListener('load', finish)
    image.addEventListener('error', finish)
    pendingImages.set(image, () => {
      image.removeEventListener('load', finish)
      image.removeEventListener('error', finish)
    })
  }
  // An image removed before it loads may never fire `load` or `error`, so it is released when it
  // leaves the document rather than kept for the rest of the recording.
  const releaseDetachedImages = (): void => {
    for (const [image, removeListeners] of pendingImages) {
      if (!image.isConnected) {
        removeListeners()
        pendingImages.delete(image)
      }
    }
  }
  const emitImageSource = (image: HTMLImageElement): void => {
    try {
      const id = record.mirror.getId(image)
      const source = imagePlaceholder(image)
      if (id < 0 || source === MASKED_IMAGE_SOURCE) {
        return
      }
      options.emit({
        type: EventType.IncrementalSnapshot,
        timestamp: Date.now(),
        data: {
          source: IncrementalSource.Mutation,
          texts: [],
          attributes: [{ id, attributes: { src: source } }],
          removes: [],
          adds: [],
        },
      })
    } catch (error) {
      options.onError?.(error)
    }
  }
  const reportedErrors = new Set<string>()
  const reportRecorderError = (error: unknown): void => {
    if (reportedErrors.size < MAX_REPORTED_RECORDER_ERRORS) {
      const message = errorMessage(error)
      if (!reportedErrors.has(message)) {
        reportedErrors.add(message)
        options.onError?.(error)
      }
    }
  }
  let sanitizingText = false
  const sanitize = (event: RrwebEvent): RrwebEvent | undefined => {
    if (event.type !== EventType.Custom) {
      return sanitizeRecorderEvent(event, sanitizeOptions)
    }
    // A scrubbing callback can log to the captured console. Recording that call would run the callback again.
    if (sanitizingText) {
      return undefined
    }
    sanitizingText = true
    try {
      return sanitizeRecorderEvent(event, sanitizeOptions)
    } finally {
      sanitizingText = false
    }
  }
  // rrweb would take a periodic checkpoint inside the event that is due for one. That event can come
  // from a page call, so the recorder takes the checkpoint itself, after the call.
  const checkpointInterval = options.checkoutEveryNms ?? 0
  let rrwebReady = false
  let lastSnapshotAt: number | undefined
  let retryDelay = SNAPSHOT_RETRY_MIN_MS
  let pendingMeta: RrwebEvent | undefined
  let checkpointTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleCheckpoint = (timestamp: number): void => {
    if (
      !recording ||
      checkpointInterval <= 0 ||
      checkpointTimer !== undefined ||
      lastSnapshotAt === undefined ||
      timestamp - lastSnapshotAt <= checkpointInterval
    ) {
      return
    }
    scheduleSnapshot(0)
  }
  const scheduleSnapshot = (delay: number): void => {
    const dueSince = lastSnapshotAt
    checkpointTimer = setTimeout(() => {
      checkpointTimer = undefined
      // The transport can ask for a snapshot of its own in the meantime.
      if (lastSnapshotAt !== dueSince) {
        return
      }
      try {
        takeFullSnapshot()
      } catch (error) {
        reportRecorderError(error)
      }
    }, delay)
  }
  const takeFullSnapshot = (): void => {
    try {
      record.takeFullSnapshot(true)
    } catch (error) {
      // rrweb holds back every DOM change from the start of a snapshot until one succeeds, so this
      // cannot wait for the next event or for the caller to try again.
      pendingMeta = undefined
      if (recording && checkpointTimer === undefined) {
        scheduleSnapshot(retryDelay)
        retryDelay = Math.min(2 * retryDelay, SNAPSHOT_RETRY_MAX_MS)
      }
      throw error
    }
  }
  const recordOptions: RrwebRecordOptions = {
    emit: (event) => {
      try {
        const sanitized = sanitize(event)
        if (event.type === EventType.Meta) {
          // The transport drops what it holds when a snapshot starts. Without the snapshot, that
          // would lose the recording so far.
          pendingMeta = sanitized
          return
        }
        if (event.type === EventType.FullSnapshot && pendingMeta !== undefined) {
          options.emit(pendingMeta)
          pendingMeta = undefined
        }
        if (sanitized !== undefined) {
          options.emit(sanitized)
        }
        if (pendingImages.size > 0 && removesNodes(event)) {
          releaseDetachedImages()
        }
      } catch (error) {
        // rrweb emits some events from inside a page call, and recording must not affect that call. A
        // caller that asks for a snapshot handles its failure.
        if (event.type !== EventType.IncrementalSnapshot) {
          throw error
        }
        reportRecorderError(error)
      }
      if (event.type === EventType.FullSnapshot) {
        rrwebReady = true
        lastSnapshotAt = event.timestamp
        retryDelay = SNAPSHOT_RETRY_MIN_MS
      } else if (event.type === EventType.IncrementalSnapshot) {
        scheduleCheckpoint(event.timestamp)
      }
    },
    // rrweb catches errors in its observer callbacks only when an error handler is registered.
    // Without one, they reach the page's global error handler. Firefox throws `Permission denied to
    // access property "nodeType"` when rrweb reads a node that the page script cannot access, such
    // as one a browser extension inserted. Returning `true` makes rrweb drop the error and keep
    // recording.
    errorHandler: (error) => {
      reportRecorderError(error)
      return true
    },
    recordCanvas: false,
    collectFonts: false,
    inlineImages: false,
    recordCrossOriginIframes: false,
    slimDOMOptions: 'all',
    hooks: {
      input: beforeUserActivity,
      mediaInteaction: beforeUserActivity,
      mouseInteraction: beforeUserActivity,
      mousemove: beforeUserActivity,
      scroll: beforeUserActivity,
      selection: beforeUserActivity,
      viewportResize: beforeUserActivity,
    },
    sampling: {
      mousemove: 100,
      mouseInteraction: true,
      scroll: 250,
      media: 800,
      input: 'last',
    },
  }

  if (options.maskAllInputs) {
    recordOptions.maskInputOptions = MASK_ALL_INPUT_OPTIONS
  } else {
    recordOptions.maskAllInputs = false
  }
  if (options.maskAllText) {
    recordOptions.maskTextSelector = '*'
  } else if (options.maskAllInputs) {
    // Cleared textareas can retain their initial value in child text nodes, and browsers copy the
    // chosen option of a customizable select into selectedcontent.
    recordOptions.maskTextSelector = ['textarea', 'option:not([value])', 'selectedcontent', options.maskTextSelector]
      .filter(Boolean)
      .join(', ')
  } else if (options.maskTextSelector !== undefined && options.maskTextSelector.length > 0) {
    recordOptions.maskTextSelector = options.maskTextSelector
  }
  if (options.blockSelector !== undefined && options.blockSelector.length > 0) {
    recordOptions.blockSelector = options.blockSelector
  }
  const stop = record(recordOptions)
  if (stop === undefined) {
    throw markSdkInternalError(new Error('logfire session replay: rrweb failed to start recording'))
  }

  return {
    stop: () => {
      recording = false
      clearTimeout(checkpointTimer)
      for (const removeListeners of pendingImages.values()) {
        removeListeners()
      }
      pendingImages.clear()
      stop()
    },
    addCustomEvent: (tag, payload) => {
      // rrweb waits for the document to load and throws until then. Nothing recorded so far could
      // hold the event.
      if (rrwebReady) {
        record.addCustomEvent(tag, payload)
      }
    },
    takeFullSnapshot,
  }
}

function errorMessage(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error)
  } catch {
    return ''
  }
}

/**
 * The addresses, without fragment, that rrweb resolves stylesheet URLs against: those of the page and
 * of each frame document that it recorded. A blocked or cross-origin frame has no recorded document.
 */
class BaseUrls {
  private readonly frames = new Set<Document>()
  private urls: string[] | undefined

  /** Read the addresses again, because a page can change them between events. */
  refresh(): void {
    this.urls = undefined
    for (const frame of this.frames) {
      if (frame.defaultView === null) {
        this.frames.delete(frame)
      }
    }
  }

  addFrame(node: Node | undefined): void {
    if (node?.nodeType === DOCUMENT_NODE_TYPE && node !== document) {
      this.frames.add(node as Document)
      this.urls = undefined
    }
  }

  read(): readonly string[] {
    this.urls ??= Array.from(
      new Set([window.location.href, document.baseURI, ...Array.from(this.frames, ({ baseURI }) => baseURI)]),
      (url) => url.split('#', 1).join('')
    )
    return this.urls
  }
}

function sanitizeRecorderEvent(event: RrwebEvent, options: SanitizeOptions): RrwebEvent | undefined {
  if (typeof event.data !== 'object' || event.data === null) {
    return event
  }
  options.styleTexts.clear()
  options.pageUrl = window.location.href
  options.baseUrls.refresh()

  const data = event.data as Record<string, unknown>
  if (event.type === EventType.Custom) {
    return sanitizeCustomEvent(event, data, options)
  }
  if (event.type === EventType.Meta) {
    if (typeof data['href'] !== 'string') {
      return event
    }

    const href = redactUrl(data['href'], options.patterns, options.pageUrl, options.transformUrl)
    return href === data['href'] ? event : { ...event, data: { ...data, href } }
  }

  if (
    options.maskInputs &&
    event.type === EventType.IncrementalSnapshot &&
    data['source'] === IncrementalSource.Scroll &&
    typeof data['id'] === 'number' &&
    options.findNode(data['id'])?.nodeName === 'SELECT'
  ) {
    return undefined
  }

  if (
    event.type === EventType.IncrementalSnapshot &&
    (data['source'] === IncrementalSource.Input || (options.maskInputs && data['source'] === IncrementalSource.MouseInteraction))
  ) {
    // A radio change identifies both the selected option and the one it replaced.
    const node = typeof data['id'] === 'number' ? options.findNode(data['id']) : undefined
    if (options.maskInputs && isChoiceControl(node)) {
      return undefined
    }
    if (data['source'] === IncrementalSource.Input) {
      if (options.maskInputs && (node === undefined || data['isChecked'] === true)) {
        return undefined
      }
      const element = describeElement(data, {}, options)
      const mask = maskFormValue(element, options.maskInputs, options.maskTextAttributes)
      if (!options.maskInputs && !mask) {
        return event
      }
      const { isChecked: _checked, ...input } = data
      return { ...event, data: { ...(options.maskInputs ? input : data), text: mask ? maskText(data['text']) : data['text'] } }
    }
  }

  if (event.type === EventType.IncrementalSnapshot && STYLESHEET_SOURCES.has(data['source'])) {
    const sanitizedData = sanitizeStylesheetData(data, options.stylesheetRules)
    return sanitizedData === data ? event : { ...event, data: sanitizedData }
  }

  if (
    event.type !== EventType.FullSnapshot &&
    (event.type !== EventType.IncrementalSnapshot || data['source'] !== IncrementalSource.Mutation)
  ) {
    return event
  }

  // Reuse ancestor lookups only within this batch. Controls can move or change roles between events.
  const sanitizedData = sanitizeSnapshotValue(data, { ...options, choiceParents: new WeakMap<Element, boolean>() })
  return sanitizedData === data ? event : { ...event, data: sanitizedData }
}

interface SnapshotOptions extends SanitizeOptions {
  choiceParents: WeakMap<Element, boolean>
}

function sanitizeSnapshotValue(value: unknown, options: SnapshotOptions): unknown {
  if (Array.isArray(value)) {
    let changed = false
    const sanitized: unknown[] = []
    for (const item of value) {
      const next = sanitizeSnapshotValue(item, options)
      if (next !== item) {
        changed = true
      }
      sanitized.push(next)
    }
    return changed ? sanitized : value
  }

  if (typeof value !== 'object' || value === null) {
    return value
  }

  const node = value as Record<string, unknown>
  if (node['type'] === SERIALIZED_DOCUMENT_NODE_TYPE && typeof node['id'] === 'number') {
    options.baseUrls.addFrame(options.findNode(node['id']))
  }
  let changed = false
  const sanitized: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(node)) {
    let next: unknown
    if (key === 'attributes' && Array.isArray(item) && options.maskInputs) {
      // An empty update still identifies the control whose state changed.
      next = (sanitizeSnapshotValue(item, options) as unknown[]).filter((update) => {
        if (typeof update !== 'object' || update === null || !('attributes' in update)) {
          return true
        }
        const attrs: unknown = update.attributes
        return typeof attrs !== 'object' || attrs === null || Object.keys(attrs).length > 0
      })
    } else if (key === 'attributes' && !Array.isArray(item)) {
      next = sanitizeAttributes(item, options, node)
    } else if (key === 'textContent' && node['type'] === SERIALIZED_TEXT_NODE_TYPE) {
      next = sanitizeText(item, node['id'], options)
    } else if (key === 'texts' && Array.isArray(item)) {
      next = mapPreservingIdentity(item, (text) => maskTextMutation(text, options))
    } else {
      next = sanitizeSnapshotValue(item, options)
    }
    if (next !== item) {
      changed = true
    }
    sanitized[key] = next
  }
  return changed ? sanitized : value
}

function sanitizeAttributes(value: unknown, options: SnapshotOptions, node: Record<string, unknown>): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return value
  }

  const attributes = value as Record<string, unknown>
  const element = describeElement(node, attributes, options)
  let changed = false
  const maskSelection = options.maskInputs && (element.tagName === 'select' || element.tagName === 'option')
  let maskedImage = false
  const sanitized: Record<string, unknown> = {}
  for (const [name, attributeValue] of Object.entries(attributes)) {
    // XML documents can bind any prefix to the XLink namespace.
    const lowerName = name.toLowerCase().replace(/^.+:href$/u, 'xlink:href')
    if (maskSelection && (lowerName === 'value' || lowerName === 'rr_scrolltop' || lowerName === 'rr_scrollleft')) {
      changed = true
      continue
    }
    if (options.maskInputs && omitChoiceState(lowerName, attributeValue, element, options.choiceParents)) {
      changed = true
      continue
    }
    let next: unknown
    if (options.maskImages && typeof attributeValue === 'string' && attributeValue.length > 0 && loadsImage(element, lowerName)) {
      next = IMAGE_ONLY_ATTRIBUTE_NAMES.has(lowerName) ? '' : MASKED_IMAGE_SOURCE
      maskedImage = true
    } else if (element.tagName === 'meta' && lowerName === 'content' && isOmittedMeta(element)) {
      next = ''
    } else if (FORM_VALUE_ATTRIBUTES.has(lowerName) && maskFormValue(element, options.maskInputs, options.maskTextAttributes)) {
      next = maskText(attributeValue)
    } else {
      next = sanitizeAttribute(lowerName, attributeValue, options)
    }
    if (next !== attributeValue) {
      changed = true
    }
    sanitized[name] = next
  }
  // The length and even the presence of a select value can identify the selected option.
  if (maskSelection && element.serialized) {
    sanitized['value'] = '***'
    changed = true
  }
  // An image can get its source from `srcset` or a `<picture>` source alone, so every serialized
  // image, and every image whose source changes, gets a placeholder `src`.
  if (options.maskImages && element.tagName === 'img' && !element.isSVG && (element.serialized || maskedImage)) {
    changed = setImagePlaceholder(sanitized, element, options) || changed
  }
  return changed ? sanitized : value
}

function sanitizeAttribute(name: string, value: unknown, options: SanitizeOptions): unknown {
  const redact = (url: string) => redactUrl(url, options.patterns, options.pageUrl, options.transformUrl)
  if (name === 'style') {
    // `redactUrlPatterns: []` without a transform keeps raw URLs, so styles are kept too, unless
    // images are masked: a style URL can load a background image.
    return options.stylesheetRules.onlyLongerThan === undefined || options.baseUrls.read().some((url) => url.length > MAX_URL_LENGTH)
      ? sanitizeStyle(value, options.inlineStyleRules)
      : value
  }
  // rrweb inlines the rules of a `<style>` element and of a readable linked stylesheet here.
  if (name === '_csstext') {
    return rewriteStylesheet(value, options.stylesheetRules)
  }
  if (typeof value !== 'string') {
    return value
  }
  // Nested HTML bypasses rrweb's text and input masks. Ping endpoints have no playback role.
  if (name === 'srcdoc' || name === 'ping') {
    return ''
  }
  // Removing the fragment of `#icon` leaves the page URL, so SVG sprite icons render blank. rrweb
  // keeps `#icon` as written on `<use>` but makes an anchor's `#section` absolute, so both forms keep
  // their fragment when the recording holds the element it names.
  if (ELEMENT_REFERENCE_ATTRIBUTE_NAMES.has(name)) {
    const reference = redactPageReference(value, options.patterns, options.pageUrl, options.transformUrl, options.recordsElementId)
    if (reference !== undefined) {
      return reference
    }
  }
  if (URL_ATTRIBUTE_NAMES.has(name)) {
    return redact(value)
  }
  if (SRCSET_ATTRIBUTE_NAMES.has(name)) {
    return redactSrcset(value, redact)
  }
  if (options.maskTextAttributes && isTextAttribute(name, value)) {
    return maskText(value)
  }
  return value
}

// Mirrors rrweb's check for the default `rr-block` class and `blockSelector`, on the element and
// its ancestors.
function isBlockedElement(element: Element, blockSelector: string | undefined): boolean {
  return (
    element.closest('.rr-block') !== null ||
    (blockSelector !== undefined && blockSelector.length > 0 && element.closest(blockSelector) !== null)
  )
}

function describeElement(node: Record<string, unknown>, attributes: unknown, options: SanitizeOptions): ElementContext {
  const id = node['id']
  const findNode = (): Element | undefined => {
    const live = typeof id === 'number' ? options.findNode(id) : undefined
    return live?.nodeType === 1 ? (live as Element) : undefined
  }
  if (node['type'] === SERIALIZED_ELEMENT_NODE_TYPE && typeof node['tagName'] === 'string') {
    const serializedAttributes = attributes as Record<string, unknown>
    return {
      // An XML document can give a tag name a prefix, as in `svg:image`.
      tagName: node['tagName'].toLowerCase().replace(/^.*:/u, ''),
      isSVG: node['isSVG'] === true,
      getAttribute: (name) => {
        const attributeValue = serializedAttributes[name]
        return typeof attributeValue === 'string' ? attributeValue : undefined
      },
      findNode,
      serialized: true,
    }
  }
  const liveElement = findNode()
  if (liveElement !== undefined) {
    return {
      tagName: liveElement.localName.toLowerCase(),
      isSVG: liveElement.namespaceURI === SVG_NAMESPACE,
      getAttribute: (name) => liveElement.getAttribute(name) ?? undefined,
      findNode: () => liveElement,
      serialized: false,
    }
  }
  // An attribute mutation whose element rrweb no longer maps. Its `src` is masked, because it may
  // load an image.
  return { tagName: '', isSVG: false, getAttribute: () => undefined, findNode: () => undefined, serialized: false }
}

function loadsImage(element: ElementContext, name: string): boolean {
  if (IMAGE_ONLY_ATTRIBUTE_NAMES.has(name)) {
    return true
  }
  const { tagName } = element
  if (name === 'src') {
    return tagName === 'img' || tagName === '' || (tagName === 'input' && element.getAttribute('type')?.toLowerCase() === 'image')
  }
  if (name === 'href' || name === 'xlink:href') {
    return (element.isSVG && (tagName === 'image' || tagName === 'feimage')) || (tagName === 'link' && !loadsOnlyOtherResources(element))
  }
  return false
}

function isOmittedMeta(meta: ElementContext): boolean {
  const name = meta.getAttribute('name')?.toLowerCase() ?? ''
  const property = meta.getAttribute('property')?.toLowerCase() ?? ''
  return (
    // An element without a name can still get one that makes its content private.
    (name === '' && property === '') ||
    meta.getAttribute('http-equiv') !== undefined ||
    OMITTED_META_NAME_PATTERN.test(name) ||
    OMITTED_META_PROPERTY_PATTERN.test(property)
  )
}

function loadsOnlyOtherResources(link: ElementContext): boolean {
  const destination = link.getAttribute('as')?.trim().toLowerCase() ?? ''
  if (destination !== '') {
    return destination !== 'image'
  }
  const relations = (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/u).filter(Boolean)
  return relations.length > 0 && relations.every((relation) => NON_IMAGE_LINK_RELATIONS.has(relation))
}

function setImagePlaceholder(attributes: Record<string, unknown>, element: ElementContext, options: SanitizeOptions): boolean {
  const node = element.findNode()
  const image = node?.localName === 'img' ? (node as HTMLImageElement) : undefined
  const source = image === undefined ? MASKED_IMAGE_SOURCE : imagePlaceholder(image)
  // The final size of an image that is still loading, even one with a provisional size from its alt
  // text or padding, is only known once it loads.
  if (image !== undefined && !image.complete) {
    options.sizeOnLoad(image)
  }
  if (attributes['src'] === source) {
    return false
  }
  attributes['src'] = source
  return true
}

function removesNodes(event: RrwebEvent): boolean {
  if (event.type !== EventType.IncrementalSnapshot || typeof event.data !== 'object' || event.data === null) {
    return false
  }
  const data = event.data as { source?: unknown; removes?: unknown }
  return data.source === IncrementalSource.Mutation && Array.isArray(data.removes) && data.removes.length > 0
}

function isTextAttribute(name: string, value: string): boolean {
  if (TEXT_ATTRIBUTE_NAMES.has(name)) {
    return true
  }
  // `data-rr-*` attributes are rrweb's own markers, which playback reads.
  return (
    name.startsWith('data-') &&
    !name.startsWith('data-rr-') &&
    !UI_STATE_DATA_ATTRIBUTE_NAMES.has(name) &&
    !FLAG_DATA_ATTRIBUTE_VALUES.has(value)
  )
}

// Playback of one element does not depend on its image addresses, so an inline style that could
// reference a URL is removed whole. rrweb records a full snapshot's style as text and a mutation's
// style as a map of changed properties, where a value with a priority is a `[value, priority]` pair.
function sanitizeStyle(value: unknown, rules: CssUrlRules): unknown {
  if (typeof value === 'string') {
    return mayReferenceCssUrl(value) ? '' : (rewriteInlineStyle(value, rules) ?? '')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return value
  }
  let changed = false
  const sanitized: Record<string, unknown> = {}
  for (const [property, propertyValue] of Object.entries(value as Record<string, unknown>)) {
    const [text, priority]: unknown[] = Array.isArray(propertyValue) ? (propertyValue as unknown[]) : [propertyValue]
    let next = propertyValue
    if (typeof text === 'string') {
      const rewritten = mayReferenceCssUrl(text) ? undefined : rewriteInlineStyle(text, rules, property)
      if (rewritten !== text) {
        next = rewritten !== undefined && Array.isArray(propertyValue) ? [rewritten, priority] : (rewritten ?? '')
        changed = true
      }
    }
    sanitized[property] = next
  }
  return changed ? sanitized : value
}

function rewriteStylesheet(value: unknown, rules: CssUrlRules): unknown {
  const css = cssArgument(value)
  return typeof css === 'string' ? rewriteCssUrls(css, rules) : css
}

// rrweb records the arguments of CSSOM calls as the page passed them, and the browser converts an
// object to text, so the text is what the recording needs.
function cssArgument(value: unknown): unknown {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') {
    return value
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- this is the conversion that the browser makes.
    return String(value)
  } catch {
    return ''
  }
}

function sanitizeText(value: unknown, id: unknown, options: SanitizeOptions): unknown {
  if (typeof value !== 'string' || value === '') {
    return value
  }
  const live = typeof id === 'number' ? options.findNode(id) : undefined
  const parent = live?.parentNode ?? undefined
  // rrweb's serialized text does not say that its parent is a `<style>`, so the live node decides.
  if (live !== undefined && parent?.nodeType === 1 && (parent as Element).localName.toLowerCase() === 'style') {
    return rewriteStyleText(value, live, parent, options.stylesheetRules, options)
  }
  // rrweb looks for the elements that mask a text among its parent elements. It finds none for a text
  // that has left the page or that is directly in a shadow root, and does not look past the root.
  if (options.maskTextAttributes || (live !== undefined && isMaskedOutsideDocument(live, options))) {
    return maskText(value)
  }
  // A text node that rrweb no longer maps may be stylesheet text.
  return live === undefined && options.stylesheetRules.onlyLongerThan === undefined && mayReferenceCssUrl(value)
    ? rewriteStylesheet(value, options.stylesheetRules)
    : value
}

function isMaskedOutsideDocument(text: Node, options: SanitizeOptions): boolean {
  let root = text.getRootNode()
  let element: Element | null = text.parentElement
  while (root.nodeType !== DOCUMENT_NODE_TYPE) {
    if (element !== null && options.masksTextIn(element)) {
      return true
    }
    if (!('host' in root)) {
      return true
    }
    element = root.host as Element
    if (options.masksTextIn(element)) {
      return true
    }
    root = element.getRootNode()
  }
  return false
}

// Playback joins the text nodes of a `<style>` element, so a URL can start in one text node and end in
// the next, and neither part alone looks like a URL. So the recorder reads the joined text. A part
// that needs no change there keeps rrweb's own text, with its resolved URLs.
function rewriteStyleText(value: string, live: Node, style: Node, rules: CssUrlRules, options: SanitizeOptions): string {
  let parts = options.styleTexts.get(style)
  if (parts === undefined) {
    const nodes = Array.from(style.childNodes).filter((child) => child.nodeType === SERIALIZED_TEXT_NODE_TYPE)
    const texts = nodes.map((node) => (node as CharacterData).data)
    const rewritten = texts.length > 1 ? rewriteCssParts(texts, rules) : texts
    parts = new Map(nodes.map((node, index) => [node, rewritten[index] === texts[index] ? undefined : rewritten[index]]))
    options.styleTexts.set(style, parts)
  }
  // rrweb masks the text itself when all text is masked, and masked text holds no URL.
  if (MASKED_TEXT_PATTERN.test(value)) {
    return value
  }
  return parts.get(live) ?? rewriteCssUrls(value, rules)
}

function maskTextMutation(value: unknown, options: SanitizeOptions): unknown {
  if (typeof value !== 'object' || value === null) {
    return value
  }
  const text = value as Record<string, unknown>
  const masked = sanitizeText(text['value'], text['id'], options)
  return masked === text['value'] ? value : { ...text, value: masked }
}

// A rule change carries no context of the rule that holds it, so a `src` set on an `@font-face`
// rule through `style.setProperty()` is masked like any other URL.
function sanitizeStylesheetData(data: Record<string, unknown>, rules: CssUrlRules): Record<string, unknown> {
  const rewrite = (value: unknown): unknown => rewriteStylesheet(value, rules)
  const rewriteRule = (value: unknown): unknown => replaceField(value, 'rule', rewrite)
  const next: Record<string, unknown> = {
    adds: mapArray(data['adds'], rewriteRule),
    replace: rewrite(data['replace']),
    replaceSync: rewrite(data['replaceSync']),
    set: rewriteDeclarationChange(data['set'], rules),
    styles: mapArray(data['styles'], (style) => replaceField(style, 'rules', (items) => mapArray(items, rewriteRule))),
  }
  let sanitized: Record<string, unknown> | undefined
  for (const [key, value] of Object.entries(next)) {
    if (value !== data[key]) {
      sanitized ??= { ...data }
      sanitized[key] = value
    }
  }
  return sanitized ?? data
}

function rewriteDeclarationChange(set: unknown, rules: CssUrlRules): unknown {
  const named = replaceField(set, 'property', cssArgument)
  const property = typeof named === 'object' && named !== null ? (named as Record<string, unknown>)['property'] : undefined
  return replaceField(named, 'value', (value) => {
    const css = cssArgument(value)
    return typeof css === 'string' ? rewriteCssDeclarationValue(typeof property === 'string' ? property : '', css, rules) : css
  })
}

function replaceField(value: unknown, key: string, map: (field: unknown) => unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return value
  }
  const record = value as Record<string, unknown>
  const field = map(record[key])
  return field === record[key] ? value : { ...record, [key]: field }
}

function mapArray(value: unknown, map: (item: unknown) => unknown): unknown {
  return Array.isArray(value) ? mapPreservingIdentity(value, map) : value
}

function mapPreservingIdentity(items: unknown[], map: (item: unknown) => unknown): unknown[] {
  const mapped = items.map(map)
  return mapped.some((item, index) => item !== items[index]) ? mapped : items
}

const MASKED_TEXT_PATTERN = /^[\s*]*$/u

// Matches rrweb's text masking, which keeps whitespace so masked layout stays close to the original.
function maskText(value: unknown): unknown {
  return typeof value === 'string' ? value.replace(/\S/gu, '*') : value
}
