import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { MAX_SCRIPT_SOURCE_URL_CODE_POINTS, normalizeScriptSourceUrl } from './scriptAttributes'

describe('page URLs of inline scripts', () => {
  it('gives the policy the whole page URL', () => {
    vi.stubGlobal('location', { href: 'https://app.example/reports' })
    const policy = vi.fn<(url: URL) => string | undefined>((url) => (url.search === '' ? url.href : undefined))
    const source = 'https://app.example/reports?private=1#top'

    expect(normalizeScriptSourceUrl(source, policy)).toBeUndefined()
    expect(policy.mock.calls[0]?.[0].href).toBe(source)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const policy = (url: URL) => url.href.replace(/abc123.*/u, '-')

  it.each([
    ['the current page', 'https://app.example/share/abc123?view=full', 'https://app.example/share/-'],
    ['an earlier page or a frame', 'https://app.example/invite/abc123', 'https://app.example/invite/-'],
    ['a script file', 'https://app.example/assets/abc123.js?v=1', 'https://app.example/assets/abc123.js'],
    ['a loaded script without an extension', 'https://app.example/bundle/abc123', 'https://app.example/bundle/abc123'],
    ['a script on another origin', 'https://cdn.example/abc123', 'https://cdn.example/abc123'],
  ])('applies the page URL policy as needed to %s', (_, source, expected) => {
    vi.stubGlobal('location', { href: 'https://app.example/share/abc123?view=full' })
    vi.spyOn(performance, 'getEntriesByType').mockReturnValue([
      { initiatorType: 'script', name: 'https://app.example/bundle/abc123?v=2' } as unknown as PerformanceResourceTiming,
    ])

    expect(normalizeScriptSourceUrl(source, policy)).toBe(expected)
    expect(normalizeScriptSourceUrl(source, () => undefined)).toBe(expected.endsWith('-') ? undefined : expected)
  })
})

describe('script attribute normalization', () => {
  it('removes credentials, queries, and fragments from HTTP URLs', () => {
    expect(normalizeScriptSourceUrl('https://user:token@cdn.example.com/app.js?account=secret#handler')).toBe(
      'https://cdn.example.com/app.js'
    )
  })

  it('uses stable placeholders for URLs that can contain payloads or per-load identifiers', () => {
    expect(normalizeScriptSourceUrl('data:text/javascript,alert(document.cookie)')).toBe('data:')
    expect(normalizeScriptSourceUrl('blob:https://example.com/550e8400-e29b-41d4-a716-446655440000')).toBe('blob:https://example.com')
    const scriptUrl = ['java', 'script:alert(document.cookie)'].join('')
    expect(normalizeScriptSourceUrl(scriptUrl)).toBe(['java', 'script:'].join(''))
  })

  it('bounds normalized HTTP URLs by Unicode code point', () => {
    const normalized = normalizeScriptSourceUrl(`https://example.com/${'😀'.repeat(MAX_SCRIPT_SOURCE_URL_CODE_POINTS)}`)

    expect(Array.from(normalized ?? '')).toHaveLength(MAX_SCRIPT_SOURCE_URL_CODE_POINTS)
    expect(normalized?.startsWith('https://example.com/')).toBe(true)
  })
})
