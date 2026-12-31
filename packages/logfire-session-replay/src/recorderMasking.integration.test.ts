/**
 * @vitest-environment jsdom
 */
import { setTimeout as delay } from 'node:timers/promises'

import { record } from '@rrweb/record'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MASKED_IMAGE_SOURCE, startRecording } from './recorder'
import type { RecorderHandle, RecorderOptions } from './recorder'
import { EventType, IncrementalSource } from './types'
import type { RrwebEvent } from './types'

let recorder: RecorderHandle | undefined

afterEach(() => {
  recorder?.stop()
  recorder = undefined
  document.head.replaceChildren()
  document.body.replaceChildren()
  history.replaceState(null, '', '/')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function start(options: Partial<RecorderOptions> = {}): RrwebEvent[] {
  recorder?.stop()
  const events: RrwebEvent[] = []
  recorder = startRecording({
    emit: (event) => {
      events.push(event)
    },
    maskAllImages: true,
    maskAllInputs: true,
    maskAllText: true,
    redactUrlPatterns: [/.+/u],
    ...options,
  })
  return events
}

async function recordedText(act: () => void | Promise<void> = () => undefined, options: Partial<RecorderOptions> = {}): Promise<string> {
  const events = start(options)
  await act()
  await delay(0)
  return JSON.stringify(events)
}

function addStyle(text: string): HTMLStyleElement {
  const style = document.createElement('style')
  style.textContent = text
  document.head.append(style)
  return style
}

/** rrweb resolves the URLs of text added to a `<style>` that it already recorded, but keeps the text. */
async function appendStyleText(text: string): Promise<void> {
  const style = document.createElement('style')
  document.head.append(style)
  await delay(0)
  style.append(text)
}

function svgImage(prefix: string): Element {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:${prefix}="http://www.w3.org/1999/xlink"><image id="picture" ${prefix}:href="https://cdn.test/marker.png?sig=marker"/><a id="link" ${prefix}:href="https://app.test/page?q=marker"><text>x</text></a></svg>`
  return document.importNode(new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement, true)
}

describe('text masking', () => {
  it('masks a title that is edited in place and then replaced', async () => {
    document.head.innerHTML = '<title>Inbox</title>'
    const text = await recordedText(() => {
      const title = document.querySelector('title')?.firstChild
      if (title) {
        title.nodeValue = 'Marker one'
      }
      document.title = 'Marker two'
    })
    expect(text).not.toContain('Marker')
  })

  it('masks text directly under a shadow root', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = host.attachShadow({ mode: 'open' })
    root.append('Marker snapshot')
    const text = await recordedText(() => {
      root.append('Marker added')
      if (root.firstChild) {
        root.firstChild.nodeValue = 'Marker edited'
      }
    })
    expect(text).not.toContain('Marker')
  })

  it('applies a text selector to text directly under a matching shadow host', async () => {
    document.body.innerHTML = '<div class="private"></div><div class="public"></div>'
    for (const host of document.body.children) {
      host.attachShadow({ mode: 'open' }).append(host.className === 'private' ? 'Marker' : 'Visible')
    }
    const text = await recordedText(undefined, { maskAllText: false, maskTextSelector: '.private' })
    expect(text).not.toContain('Marker')
    expect(text).toContain('Visible')
  })

  it('omits the content of a meta element that gets its name after it was recorded', async () => {
    const text = await recordedText(
      async () => {
        const meta = document.createElement('meta')
        document.head.append(meta)
        await delay(0)
        meta.name = 'description'
        meta.content = 'marker'
      },
      { maskAllText: false }
    )
    expect(text).not.toContain('marker')
  })

  it('keeps other meta content when text masking is off', async () => {
    document.head.innerHTML = '<meta name="viewport" content="width=device-width"><meta name="app-user" content="visible">'
    const text = await recordedText(undefined, { maskAllText: false })
    expect(text).toContain('width=device-width')
    expect(text).toContain('"content":"visible"')
  })
})

describe('URL attributes', () => {
  it.each(['xlink', 'ns1'])('masks SVG images and redacts SVG links with the XLink prefix %s', async (prefix) => {
    document.body.append(svgImage(prefix))
    const text = await recordedText()
    expect(text).not.toContain('marker')
    expect(text).toContain(MASKED_IMAGE_SOURCE)
  })

  it('masks an SVG image with a prefixed tag name', async () => {
    const svg =
      '<svg:svg xmlns:svg="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><svg:image xlink:href="https://cdn.test/marker.png"/></svg:svg>'
    document.body.append(document.importNode(new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement, true))
    expect(await recordedText()).not.toContain('marker')
  })

  it.each(['icon', 'apple-touch-icon', 'mask-icon', 'prefetch', 'alternate icon', 'image_src'])(
    'masks the address of a %s link with the images',
    async (rel) => {
      document.head.innerHTML = `<link rel="${rel}" href="https://cdn.test/marker-one.png">`
      const text = await recordedText(() => {
        document.querySelector('link')?.setAttribute('href', 'https://cdn.test/marker-two.png')
      })
      expect(text).not.toContain('marker')
    }
  )

  it('keeps the address of links that load no image', async () => {
    document.head.innerHTML =
      '<link rel="stylesheet" href="https://cdn.test/theme.css"><link rel="preload" as="font" href="https://cdn.test/a.woff2">'
    const text = await recordedText()
    expect(text).toContain('https://cdn.test/theme.css')
    expect(text).toContain('https://cdn.test/a.woff2')
  })

  it('records the same address for in-page links whatever query they hold', async () => {
    history.replaceState(null, '', '/thread?member=2')
    document.body.innerHTML = '<p id="comments"></p>' + [1, 2, 3].map((n) => `<a href="?member=${String(n)}#comments"></a>`).join('')
    const text = await recordedText()
    const links = [...text.matchAll(/"href":"([^"]*comments)"/gu)].map((match) => match[1])
    expect(links).toEqual(Array.from({ length: 3 }, () => `${location.origin}/thread#comments`))
  })

  it('records the same address for in-page links whatever path segment transformUrl hides', async () => {
    history.replaceState(null, '', '/member/2')
    document.body.innerHTML = '<p id="comments"></p>' + [1, 2, 3].map((n) => `<a href="/member/${String(n)}#comments"></a>`).join('')
    const text = await recordedText(undefined, { transformUrl: (url) => url.replace(/\/member\/\d+/u, '/member/:id') })
    const links = [...text.matchAll(/"href":"([^"]*:id[^"]*)"/gu)].map((match) => match[1]).slice(1)
    expect(new Set(links).size).toBe(1)
  })
})

describe('long addresses', () => {
  // Counts the text that the URL parser reads, because time depends on the machine.
  function countParsedText(): () => number {
    let parsed = 0
    const NativeURL = URL
    vi.stubGlobal(
      'URL',
      class extends NativeURL {
        constructor(url: string | URL, base?: string | URL) {
          super(url, base)
          parsed += String(url).length + (base === undefined ? 0 : String(base).length)
        }
      }
    )
    return () => parsed
  }

  it('shortens long addresses also when URLs are recorded as they are', async () => {
    const raw = { maskAllImages: false, maskAllText: false, redactUrlPatterns: [] }
    const base = document.createElement('base')
    base.href = `https://e.test/${'a'.repeat(5_000)}/`
    document.head.append(base)
    const links = await recordedText(() => {
      document.body.innerHTML =
        '<p style="background:url(x)">x</p><a href="x">x</a><img srcset="y 1x, z 2x"><a href="https://e.test/p?q=1#r">x</a>'
    }, raw)
    expect(links).not.toContain('a'.repeat(5_000))
    expect(links).toContain('https://e.test/p?q=1#r')
    base.remove()

    history.replaceState(null, '', `/page?next=/${'b'.repeat(5_000)}/c`)
    const css = '/* note?@ */.a{background:url(photo.png)}.b{content:"what?"}/* url(photo.png) */'
    const styles = await recordedText(async () => {
      await appendStyleText(css)
      document.body.innerHTML = '<p style="background:url(photo.png)">x</p>'
    }, raw)
    expect(styles.replace(/"href":"[^"]*"/gu, '')).not.toContain('b'.repeat(5_000))
    expect(styles).toContain('/* note?@ */.a{background')
    expect(styles).toContain('.b{content:\\"what?\\"}')
  })

  it('does not parse the page fragment again for every link', async () => {
    history.replaceState(null, '', `/page#${'a'.repeat(100_000)}`)
    document.body.innerHTML = '<a href="/other"></a><a href="#x"></a><i style="color:red"></i>'.repeat(200)
    const parsedText = countParsedText()
    await recordedText()
    expect(parsedText()).toBeLessThan(200_000)
  })

  it('does not parse the links that a long base address makes', async () => {
    document.head.innerHTML = `<base href="/${'a'.repeat(100_000)}/">`
    document.body.innerHTML = '<a href="other"></a>'.repeat(200)
    const parsedText = countParsedText()
    const text = await recordedText()
    expect(parsedText()).toBeLessThan(200_000)
    expect(text.length).toBeLessThan(200_000)
  })
})

describe('stylesheet URLs', () => {
  it('masks image URLs in CSSOM arguments that are not strings', async () => {
    const style = addStyle('.a{color:red}')
    const text = await recordedText(() => {
      const sheet = style.sheet
      const rule = '.b{background:url(https://cdn.test/marker.png)}'
      sheet?.insertRule([rule] as unknown as string)
      sheet?.insertRule(Object(rule) as string)
      sheet?.insertRule({ toString: () => rule, rule } as unknown as string)
    })
    expect(text).not.toContain('marker')
    expect(text.split('.b{background:').length).toBe(4)
  })

  it('masks a declaration whose custom property name holds a quote', async () => {
    const style = addStyle('.a{color:red}')
    const text = await recordedText(() => {
      const rule = style.sheet?.cssRules[0] as CSSStyleRule
      rule.style.setProperty("--avatar-o'brien", 'url(https://cdn.test/marker.png?sig=1)')
    })
    expect(text).not.toContain('marker')
  })

  it('removes the page query and credentials that a relative font address inherits', async () => {
    history.replaceState(null, '', '/account/reset?token=marker&next=/dashboard')
    addStyle('.a{color:red}')
    const text = await recordedText(async () => appendStyleText('@font-face{font-family:F;src:url(brand.woff2)}'))
    expect(text).toContain('@font-face')
    expect(text).not.toContain('marker')
  })

  it('removes the inherited page query when images are recorded', async () => {
    history.replaceState(null, '', '/account/reset?token=marker&next=/dashboard')
    const text = await recordedText(async () => appendStyleText('.a{background:url(photo.png)}'), { maskAllImages: false })
    expect(text).toContain('.a{background')
    expect(text).not.toContain('marker')
  })

  /** The recorded form of one rule for each guess, with the guess itself taken out. */
  async function recordedForms(page: string, rule: (guess: string) => string, guesses: string[], options: Partial<RecorderOptions> = {}) {
    document.head.replaceChildren()
    history.replaceState(null, '', page)
    const events = start(options)
    for (const guess of guesses) {
      // eslint-disable-next-line no-await-in-loop -- each rule is recorded on its own.
      await appendStyleText(rule(guess))
    }
    await delay(0)
    recorder?.stop()
    const forms = events
      .flatMap((event) => (event.data as { adds?: { node: { textContent?: string } }[] }).adds ?? [])
      .flatMap(({ node }) => (node.textContent === undefined || node.textContent === '' ? [] : [node.textContent]))
    expect(forms.length).toBe(guesses.length)
    return new Set(
      forms.map((form, index) =>
        form
          .split(MASKED_IMAGE_SOURCE)
          .join('MASKED')
          .split(guesses[index] ?? '')
          .join('GUESS')
      )
    )
  }

  const hideSegment = (url: string) => url.replace(/\/reset\/[^/#?]+/u, '/reset/:token')

  it.each([
    ['a font query', '/forum?member=4821', (guess: string) => `@font-face{font-family:F;src:url(/f.woff2?member=${guess})}`, {}],
    [
      'a query on the page path',
      '/forum?member=4821&next=/x',
      (guess: string) => `@font-face{font-family:F;src:url(/forum?member=${guess})}`,
      {},
    ],
    [
      'a query on the path of a page without an inherited query',
      '/forum?member=4821',
      (guess: string) => `@font-face{font-family:F;src:url(/forum?member=${guess})}`,
      {},
    ],
    ['an image query', '/forum?member=4821', (guess: string) => `.a{background:url(/f.png?member=${guess})}`, { maskAllImages: false }],
    ['a page fragment', '/forum/thread#4821', (guess: string) => `.a{filter:url(#${guess})}`, {}],
    ['a page fragment on a directory', '/forum/#4821', (guess: string) => `.a{filter:url(#${guess})}`, {}],
    ['a fragment on the page path', '/forum/thread#4821', (guess: string) => `.a{filter:url(/forum/thread#${guess})}`, {}],
    ['a hidden path', '/reset/4821', (guess: string) => `.a{filter:url(/reset/${guess}#c)}`, { transformUrl: hideSegment }],
    ['a hidden directory', '/reset/4821/edit', (guess: string) => `.a{filter:url(/reset/${guess}/#c)}`, { transformUrl: hideSegment }],
    [
      'a query on a hidden path',
      '/reset/4821',
      (guess: string) => `@font-face{font-family:F;src:url(/reset/${guess}?a=1)}`,
      { transformUrl: hideSegment },
    ],
  ] as const)('records the same form whether or not %s has the text of the page address', async (_name, page, rule, options) => {
    const forms = await recordedForms(page, rule, ['4', '48', '4821', '4820', '5'], options)
    expect(forms.size).toBe(1)
  })

  it('keeps the query of a font and the reference to a filter', async () => {
    history.replaceState(null, '', '/account/live?v=4&next=1#section')
    const text = await recordedText(async () =>
      appendStyleText('@font-face{font-family:F;src:url(/f.woff2?v=4)}.a{filter:url(#blur)}.b{mask:url("#fade")}')
    )
    expect(text).toContain('/f.woff2?v=4')
    expect(text).toContain('#blur')
    expect(text).toContain('#fade')
  })

  it('removes the part of the page query that a relative address without a name takes over', async () => {
    history.replaceState(null, '', '/account/reset?token=marker&next=/dashboard')
    const text = await recordedText(async () =>
      appendStyleText('@font-face{font-family:F;src:url(.)}@font-face{font-family:G;src:url(..)}')
    )
    expect(text).toContain('@font-face')
    expect(text).not.toContain('marker')
  })

  it('removes the query that a stylesheet URL takes over from a frame or a base address', async () => {
    const rules = '@font-face{font-family:F;src:url(.)}.a{background:url(.)}.b{background:url(https://app.test/f.png?v=4)}'
    const frame = document.createElement('iframe')
    document.body.append(frame)
    const text = await recordedText(
      async () => {
        const inner = frame.contentDocument
        if (inner === null) {
          throw new Error('the frame has no document')
        }
        inner.head.innerHTML = `<base href="/embed?token=marker&next=/x"><style>${rules}</style>`
        await delay(0)
        document.head.innerHTML = '<base href="/other?token=marker&next=/x">'
        await appendStyleText(rules)
      },
      { maskAllImages: false }
    )
    expect(text).toContain('/f.png?v=4')
    expect(text).toContain('@font-face')
    expect(text).not.toContain('marker')
  })

  it('keeps the query of a URL on the page path when the page has no query to take over', async () => {
    history.replaceState(null, '', '/?tab=1')
    const text = await recordedText(async () => appendStyleText('@import url(/?custom-css=abc);'))
    expect(text).toContain('/?custom-css=abc')
  })

  it.each([
    '@import "url(a.png)";',
    '@font-face{font-family:F;src:"url(a)"}',
    `.a{background:image-set("data:image/svg+xml,<svg fill='url(#g)'/>" 1x)}`,
    '.a{background:image-set("url(a.png)" 1x)}',
    '.a{width:--my-url(a)}',
    '.a{width:--my-url("a.png")}',
    `.a{background:URL("data:image/svg+xml,<svg fill='url(#g)'/>")}`,
    '@font-face{font-family:F;src:URL("x url(a)")}',
    '@import u\\72l("x url(a)");',
    '@url(a);',
    '/* url(a.png) */',
    '.a{content:"url(a.png) url(b.png)"}',
  ])('does not record the page address that rrweb writes into %s', async (rule) => {
    const transformUrl = (url: string) => url.replace(/hidden/u, ':id')
    for (const maskAllImages of [true, false]) {
      history.replaceState(null, '', '/reset/hidden/edit?token=marker&next=/dash')
      // eslint-disable-next-line no-await-in-loop -- one recording at a time.
      const inQuery = await recordedText(async () => appendStyleText(rule), { maskAllImages, transformUrl })
      expect(inQuery).not.toMatch(/marker|hidden/u)
      history.replaceState(null, '', '/reset/hidden/edit')
      // eslint-disable-next-line no-await-in-loop -- one recording at a time.
      const inPath = await recordedText(async () => appendStyleText(rule), { maskAllImages, transformUrl })
      expect(inPath).not.toMatch(/marker|hidden/u)
    }
  })

  it('keeps a fragment in an image address only when it names an element', async () => {
    history.replaceState(null, '', '/app/live#marker')
    const text = await recordedText(async () => appendStyleText(`.a{background:url(${location.href})}`))
    expect(text.replace(/"href":"[^"]*"/gu, '')).not.toContain('marker')
  })
})

describe('page calls', () => {
  it('runs a page call whatever recording it does', () => {
    const style = addStyle('.a{color:red}')
    const errors: unknown[] = []
    start({
      emit: (event) => {
        if (
          event.type === EventType.IncrementalSnapshot &&
          (event.data as { source: number }).source === IncrementalSource.StyleSheetRule
        ) {
          throw new Error('emit failed')
        }
      },
      onError: (error) => {
        errors.push(error)
      },
    })
    style.sheet?.insertRule('.b{color:blue}', 0)
    expect(style.sheet?.cssRules).toHaveLength(2)
    expect(errors).toEqual([new Error('emit failed')])
  })

  // rrweb keeps the `Date.now` it found at import, so this test cannot use fake timers.
  it('takes a periodic checkpoint after the page call that is due for one, and waits after a failure', async () => {
    const style = addStyle('.a{color:red}')
    const events = start({ checkoutEveryNms: 20 })
    const count = () => events.filter((event) => event.type === EventType.FullSnapshot).length
    expect(count()).toBe(1)
    await delay(40)
    style.sheet?.insertRule('.b{color:blue}', 0)
    expect(count()).toBe(1)
    await delay(5)
    expect(count()).toBe(2)

    const snapshot = vi.spyOn(record, 'takeFullSnapshot').mockImplementation(() => {
      throw new Error('snapshot failed')
    })
    await delay(40)
    for (let index = 0; index < 5; index++) {
      style.sheet?.insertRule('.c{color:blue}', 0)
      // eslint-disable-next-line no-await-in-loop -- each call must be able to start its own checkpoint.
      await delay(5)
    }
    expect(style.sheet?.cssRules).toHaveLength(7)
    expect(snapshot).toHaveBeenCalledTimes(1)
  })

  it('records DOM changes again soon after a checkpoint that rrweb could not finish', async () => {
    const target = document.body.appendChild(document.createElement('p'))
    const style = addStyle('.a{color:red}')
    const events = start({ checkoutEveryNms: 20 })
    const metas = () => events.filter((event) => event.type === EventType.Meta).length
    await delay(40)
    let failures = 0
    Object.defineProperty(target, 'attributes', {
      configurable: true,
      get: () => {
        failures++
        Reflect.deleteProperty(target, 'attributes')
        throw new Error('attributes failed')
      },
    })
    style.sheet?.insertRule('.b{color:blue}', 0)
    await delay(5)
    expect(failures).toBe(1)
    // Without its snapshot, this event would make the transport drop what it holds.
    expect(metas()).toBe(1)
    await vi.waitFor(
      () => {
        expect(metas()).toBe(2)
      },
      { timeout: 4_000 }
    )
    const recorded = events.length
    target.setAttribute('class', 'later')
    await delay(5)
    expect(events.length).toBeGreaterThan(recorded)
  })

  // rrweb records the text of an SVG stylesheet node by node.
  it('masks an SVG stylesheet of many text nodes in time that grows with its length', () => {
    const elapsed = (count: number): number => {
      const style = document.createElementNS('http://www.w3.org/2000/svg', 'style')
      for (let index = 0; index < count; index++) {
        style.append(document.createTextNode('.a{background:url(/a.png)}'))
      }
      document.body.replaceChildren(style)
      const began = performance.now()
      start({ maskAllText: false })
      const time = performance.now() - began
      recorder?.stop()
      return time
    }
    // The shortest of several runs, because other work on the machine only adds time.
    const shortest = (count: number): number => Math.min(...Array.from({ length: 4 }, () => elapsed(count)))
    const small = Math.max(shortest(2_000), 5)
    // For eight times the text. The margin allows for a busy machine.
    expect(shortest(16_000) / small).toBeLessThan(20)
  })
})
