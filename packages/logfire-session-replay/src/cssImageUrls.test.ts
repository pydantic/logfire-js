import { describe, expect, it } from 'vitest'

import { maskCssDeclarationValue, maskCssImageUrls, rewriteCssUrls } from './cssImageUrls'
import { cleanStylesheetUrl, cssElementReference } from './privacy'

const masked = 'url("MASKED")'

function mask(css: string): string {
  return maskCssImageUrls(css, 'MASKED', (url) =>
    cssElementReference(url, [/.+/u], 'https://app.test/org/live?tab=1#top', undefined, (id) => id !== 'top')
  )
}

describe('maskCssImageUrls', () => {
  it('returns the same text when nothing references a URL', () => {
    const css = '.a{color:red}/* rr_split */.b:hover{margin:0}'
    expect(mask(css)).toBe(css)
  })

  it('replaces unquoted, quoted, and spaced url() values with the placeholder', () => {
    expect(mask('.a{background:url(/a.png) no-repeat}')).toBe(`.a{background:${masked} no-repeat}`)
    expect(mask(`.a{background:url('https://cdn.test/a.png?sig=1')}`)).toBe(`.a{background:${masked}}`)
    expect(mask('.a{cursor:url( "a.cur" ) 2 2,auto}')).toBe(`.a{cursor:${masked} 2 2,auto}`)
    expect(mask('.a{--bg:url(a.png);list-style:url(b.png)}')).toBe(`.a{--bg:${masked};list-style:${masked}}`)
  })

  it('finds url() through letter case, escapes, and modifiers', () => {
    expect(mask('.a{background:URL(a.png)}')).toBe(`.a{background:${masked}}`)
    expect(mask('.a{background:u\\72l(a.png)}')).toBe(`.a{background:${masked}}`)
    expect(mask('.a{background:url(a\\)b.png) red}')).toBe(`.a{background:${masked} red}`)
    expect(mask('.a{background:url("a.png" crossorigin(anonymous)) red}')).toBe(`.a{background:${masked} red}`)
  })

  it('replaces the string URLs of image-set() and src()', () => {
    expect(mask('.a{background:image-set("a.png" 1x,url(b.png) 2x)}')).toBe(`.a{background:image-set("MASKED" 1x,${masked} 2x)}`)
    expect(mask(".a{background:-webkit-image-set('a.png' 1x)}")).toBe('.a{background:-webkit-image-set("MASKED" 1x)}')
    expect(mask('.a{background:src("a.png")}')).toBe('.a{background:src("MASKED")}')
  })

  it('replaces string URLs in the fallback of var(), env(), and attr()', () => {
    expect(mask('.a{background:image-set(var(--avatar, "/avatar?token=secret") 1x)}')).toBe(
      '.a{background:image-set(var(--avatar, "MASKED") 1x)}'
    )
    expect(mask('.a{background:image-set(env(x, var(--y, "a.png")) 1x)}')).toBe('.a{background:image-set(env(x, var(--y, "MASKED")) 1x)}')
    expect(mask('.a{background:image-set(attr(data-x, "a.png") 1x)}')).toBe('.a{background:image-set(attr(data-x, "MASKED") 1x)}')
    expect(mask('.a{content:var(--label, "a.png")}')).toBe('.a{content:var(--label, "")}')
  })

  it('treats a URL with Unicode space before data: as a path, not a data URL', () => {
    expect(mask('.a{background:image-set("\\a0 data:/avatar?token=secret" 1x)}')).toBe('.a{background:image-set("MASKED" 1x)}')
    expect(mask('.a{background:url(\\a0 data:/avatar?token=secret)}')).toBe(`.a{background:${masked}}`)
    expect(mask('.a{background:url( data:image/png;base64,AA== )}')).toBe('.a{background:url( data:image/png;base64,AA== )}')
  })

  it('masks a custom property string that looks like a URL, because var() can make it one', () => {
    expect(mask('.a{--avatar:"/avatar?token=secret"}')).toBe('.a{--avatar:"MASKED"}')
    expect(mask(':root{--bg:\'https://cdn.test/a.png\';--icon:image-set("icons/a.svg" 1x)}')).toBe(
      ':root{--bg:"MASKED";--icon:image-set("MASKED" 1x)}'
    )
    expect(mask(':root{--icon:"icons/a.svg";--logo:"logo.png?v=2"}')).toBe(':root{--icon:"MASKED";--logo:"MASKED"}')
    const kept = ':root{--label:"Loading...";--font:"Inter";--sep:" / ";--icon:"data:image/png;base64,AA=="}'
    expect(mask(kept)).toBe(kept)
  })

  it('reads a NUL before data: as U+FFFD, which makes a relative path', () => {
    expect(mask('.a{background:url("\u0000data:/avatar?token=secret")}')).toBe(`.a{background:${masked}}`)
  })

  it('keeps strings that hold no URL', () => {
    const css =
      '@charset "utf-8";.a{content:"Loading..." " / " "\\e900" "Are you sure?" "km/h";font-family:"Inter";quotes:"«" "»";grid-template-areas:"a b"}' +
      'a[href^="https://"]:lang("en"){clip-path:path("M0 0L9 9");--sep:" / ";--label:"Loading..."}@container style(--x:"a"){.b{width:calc(1px/2)}}'
    expect(mask(css)).toBe(css)
  })

  it('empties strings outside image values that hold a URL', () => {
    expect(mask('.a{content:"url(a.png)";font-family:"/a.png"}')).toBe('.a{content:"";font-family:""}')
    expect(mask('img[src="https://cdn.test/a.png?sig=1"]{color:red}')).toBe('img[src=""]{color:red}')
    expect(mask(`.a{-ms-filter:"progid:X.AlphaImageLoader(src='/img/a')"}`)).toBe('.a{-ms-filter:""}')
  })

  it('keeps data: URLs and element references, but not fragment routes', () => {
    const css = '.a{background:url("data:image/svg+xml,%3Csvg%3E%3C/svg%3E");mask:url(DATA:image/png;base64,AA==)}.b{filter:url(#blur)}'
    expect(mask(css)).toBe(css)
    expect(mask('.a{clip-path:url("#clip")}')).toBe('.a{clip-path:url("#clip")}')
    expect(mask('.a{filter:url(#/reset?token=secret)}')).toBe(`.a{filter:${masked}}`)
  })

  it('records a reference to an element of the page in its id form', () => {
    expect(mask('.a{filter:url("https://app.test/org/live#blur")}')).toBe('.a{filter:url("#blur")}')
    expect(mask('.a{filter:url(https://app.test/org/live?tab=2#blur)}')).toBe('.a{filter:url("#blur")}')
    // rrweb resolves `url(#blur)` in a `<style>` element against the page directory.
    expect(mask('.a{filter:url("https://app.test/org/#blur")}')).toBe('.a{filter:url("#blur")}')
    expect(mask('.a{background:image-set("https://app.test/org/live#icon" 1x)}')).toBe('.a{background:image-set("#icon" 1x)}')
    expect(mask('.a{mask:url(https://cdn.test/sprite.svg#icon)}')).toBe(`.a{mask:${masked}}`)
    expect(mask('.a{mask:url(https://app.test/org/other#icon)}')).toBe(`.a{mask:${masked}}`)
    expect(mask('.a{mask:url(https://app.test/#icon)}')).toBe(`.a{mask:${masked}}`)
  })

  it('empties comments that could hold a URL among the modifiers of a kept url()', () => {
    expect(mask('@font-face{src:url("a.woff" /* url(secret.png) */ /**/)}')).toBe('@font-face{src:url("a.woff" /**/ /**/)}')
    expect(mask('.a{background:url("a.png" /* url(secret.png) */)}')).toBe(`.a{background:${masked}}`)
    expect(mask('@font-face{src:url("a.woff" /* url(secret.png)')).toBe('@font-face{src:!')
  })

  it('keeps @font-face sources only in the src descriptor of that rule', () => {
    const fontFace = '@font-face{font-family:Inter;SRC:url(/inter.woff2) format("woff2"),url(inter.woff)}'
    expect(mask(fontFace)).toBe(fontFace)
    expect(mask('@supports (display:grid){@font-face{src:url(a.woff)}}')).toBe('@supports (display:grid){@font-face{src:url(a.woff)}}')
    expect(mask('@font-face{src:url(a.woff);background:url(a.png)}')).toBe(`@font-face{src:url(a.woff);background:${masked}}`)
    expect(mask('@font-face{src:url(a.woff)}.a{src:url(a.png)}')).toBe(`@font-face{src:url(a.woff)}.a{src:${masked}}`)
  })

  it('masks a source when it cannot identify the @font-face rule', () => {
    expect(mask('@font-\\66 ace{src:url(a.woff)}')).toBe(`@font-\\66 ace{src:${masked}}`)
    expect(mask('@font-face-x{src:url(a.woff)}')).toBe(`@font-face-x{src:${masked}}`)
  })

  it('keeps @import and @namespace URLs, and masks the rules after them', () => {
    const css = '@import url(theme.css) layer(base);@import "print.css" print;@namespace svg url(http://www.w3.org/2000/svg);'
    expect(mask(css)).toBe(css)
    expect(mask('@import url(theme.css);.a{background:url(a.png)}')).toBe(`@import url(theme.css);.a{background:${masked}}`)
  })

  it('masks URLs inside nested blocks', () => {
    expect(mask('@media (min-width:1px){.a:hover{background:url(a.png)}}')).toBe(`@media (min-width:1px){.a:hover{background:${masked}}}`)
  })

  it('empties a comment that could hold a URL and keeps the rrweb split markers', () => {
    expect(mask('/* url(a.png) */.a{color:red}/* rr_split */.b{}')).toBe('/**/.a{color:red}/* rr_split */.b{}')
  })

  it('reads CRLF as one newline after an escape', () => {
    expect(mask('.a{background:u\\72\r\nl(/avatar?token=secret)}')).toBe(`.a{background:${masked}}`)
    expect(mask('.a{background:image-set("a\\\r\nb.png" 1x)}')).toBe('.a{background:image-set("MASKED" 1x)}')
    expect(mask('@font-face{src:url("a\\\r\nb.woff")}')).toBe('@font-face{src:url("a\\\r\nb.woff")}')
  })

  it('discards a declaration that the browser cannot read, and keeps the ones around it', () => {
    expect(mask('.a{background:url(a.png')).toBe('.a{background:!')
    expect(mask('.a{background:url("a.png')).toBe('.a{background:!')
    expect(mask('.a{background:image-set("a.png\n1x)}')).toBe('.a{background:!}')
    expect(mask('.a{color:red;--c:url(a b);margin:0}')).toBe('.a{color:red;--c:!;margin:0}')
    expect(mask('.a{background:url(https://app.test/c(42)/reset?token=x&next=/bg.png);margin:0}')).toBe('.a{background:!;margin:0}')
    expect(mask('.a{background:url(https://app.test/org/ "https://cdn.test/scan(1).jpg?sig=x" );margin:0}')).toBe('.a{background:!')
    expect(mask(`.a{background:url('https://app.test/it's)/avatar.png')}`)).toBe('.a{background:!')
    expect(mask('/* url(a.png)')).toBe('/**/')
  })

  it('ends a keep context at the next semicolon, also after an unclosed parenthesis', () => {
    expect(mask('@font-face{src:local((x);background:url(a.png)}')).toBe(`@font-face{src:local((x);background:${masked}}`)
    expect(mask('@import foo((;.a{background:url(a.png)}')).toBe(`@import foo((;.a{background:${masked}}`)
  })

  it('treats a backslash before a newline as plain text', () => {
    const css = '.a{color:red}\\\n.b{color:blue}'
    expect(mask(css)).toBe(css)
  })

  it('reads an escape and the word after it as one name, as the browser does', () => {
    expect(mask('.a{background:re\\64  url(https://cdn.test/a.png)}')).toBe(`.a{background:re\\64  ${masked}}`)
    expect(mask('.a{background:re\\64 url("https://cdn.test/a.png")}')).toBe('.a{background:!}')
    expect(mask('.a{background:#ff\\66 url(https://cdn.test/a.png)}')).toBe('.a{background:!}')
    expect(mask('.a{background:re\\64 image-set("a" 1x)}')).toBe('.a{background:re\\64 image-set("MASKED" 1x)}')
  })

  it('reads braces and semicolons inside a value as part of the value', () => {
    expect(mask('.a{--slides:[{"src":"/files/a.png?signature=1"}];margin:0}')).toBe('.a{--slides:[{"src":"MASKED"}];margin:0}')
    expect(mask('.a{--x:{a:b;c:"/d.png"};margin:0}')).toBe('.a{--x:{a:b;c:"MASKED"};margin:0}')
    expect(mask('.a{background:var(--brand,(;@import)) url(https://cdn.test/a.png)}')).toBe(
      `.a{background:var(--brand,(;@import)) ${masked}}`
    )
    expect(mask('.a{background:image-set(if(media(print):"a.png";else:"b.png") 1x)}')).toBe(
      '.a{background:image-set(if(media(print):"MASKED";else:"MASKED") 1x)}'
    )
  })

  it('keeps class and layer names that look like an image extension', () => {
    const css =
      '.a{content:"x"}@supports selector(.png){a{color:red}}@supports selector(:is(a.svg, b)){a{color:red}}@scope (.ico) to (.gif){a{color:red}}@layer base.webp{a{color:red}}' +
      '@supports selector(.png) and (aspect-ratio:16/9){a{color:red}}@supports (aspect-ratio:16/9) and selector(.png){a{color:red}}'
    expect(mask(css)).toBe(css)
    expect(mask('.a{content:"x"}@supports (a.png){a{color:red}}')).toBe('.a{content:"x"}@supports{a{color:red}}')
    for (const prelude of ['@layer users/ada.png', '@layer ada.png/7f3a', '@scope (users/ada.png)', '@supports selector(ada.png/7f3a)']) {
      expect(mask(`.a{content:"x"}${prelude}{a{color:red}}`)).toBe(`.a{content:"x"}${prelude.split(' ')[0] ?? ''}{a{color:red}}`)
    }
  })

  it('masks URL strings with spaces, relative paths, and escaped names in custom properties', () => {
    expect(mask('.a{--avatar:"/files/my photo.png?sig=1"}')).toBe('.a{--avatar:"MASKED"}')
    expect(mask('.a{--avatar:"uploads/7f3a"}')).toBe('.a{--avatar:""}')
    expect(mask('.a{--avatar:"avatar?7f3a";background:image-set(var(--avatar) 1x)}')).toBe(
      '.a{--avatar:"";background:image-set(var(--avatar) 1x)}'
    )
    expect(mask('.a{--avatar:"?7f3a"}')).toBe('.a{--avatar:""}')
    const labels = '.a{--label:"Ready? Go";--end:"Ready?";--a:"What?!";--b:"Really??";--c:"(new?)"}'
    expect(mask(labels)).toBe(labels)
    expect(mask('.a{\\--avatar:"/a.png?sig=1"}')).toBe('.a{\\--avatar:"MASKED"}')
    expect(mask('@property --a{syntax:"*";initial-value:"uploads/7f3a"}')).toBe('@property --a{syntax:"*";initial-value:""}')
    expect(mask('.a{--a:https://cdn.test/a;--b:photos/a.png;--c:https\\:\\/\\/cdn.test\\/a;margin:0}')).toBe(
      '.a{--a:!;--b:!;--c:!;margin:0}'
    )
  })

  it('keeps a media rule whose query it discards, because later changes address rules by index', () => {
    expect(mask('@media (a://b){.a{color:red}}')).toBe('@media not all{.a{color:red}}')
    expect(mask('.a:not(url(a b)){color:red}.b{margin:0}')).toBe('{color:red}.b{margin:0}')
  })

  it('empties a comment before a statement that it discards', () => {
    const comment = '/* url(https://cdn.test/a.png?sig=1) */'
    expect(mask(`a{${comment}background:url(foo bar.png);color:red}`)).toBe('a{/**/background:!;color:red}')
    expect(mask(`${comment}@media (x:url(a b)){.a{color:red}}`)).toBe('/**/@media not all{.a{color:red}}')
    expect(mask(`${comment}@layer url(a b);.b{margin:0}`)).toBe('/**/@layer;.b{margin:0}')
  })

  it('keeps attribute selectors in the older names of :is()', () => {
    const css = ':-webkit-any(input[type="text"],[type="email"]){color:red}:-moz-any([a="b"]){margin:0}'
    expect(mask(css)).toBe(css)
  })

  it('empties comments, also when they hold a plain address', () => {
    expect(mask('.a{color:red}/* https://cdn.test/a.png?sig=1 */')).toBe('.a{color:red}/**/')
  })

  it('reads a token across the markers that rrweb puts between text nodes', () => {
    expect(mask('.a{--x:"https://cdn.test/a/* rr_split */b.png?sig=1";margin:0}')).toBe('.a{--x:"MASKED"/* rr_split */;margin:0}')
    expect(mask('.a{background:ur/* rr_split */l(https://cdn.test/a.png)}/* rr_split */.b{}')).toBe(
      `.a{background:${masked}/* rr_split */}/* rr_split */.b{}`
    )
  })

  it('masks data: URLs that hold a stylesheet', () => {
    expect(mask('@import "data:text/css,.a{background:url(https://cdn.test/a.png)}";')).toBe('@import "MASKED";')
  })
})

describe('maskCssDeclarationValue', () => {
  const maskValue = (property: string, value: string) => maskCssDeclarationValue(property, value, 'MASKED', () => undefined)

  it('reads the property name as a name, whatever characters it holds', () => {
    expect(maskValue("--avatar-o'brien", 'url(a.png?sig=1)')).toBe(masked)
    expect(maskValue('--a:b;c', '"/a.png"')).toBe('"MASKED"')
    expect(maskValue('src', 'url(a.woff)')).toBe(masked)
    expect(maskValue('color', 'red')).toBe('red')
  })

  it('returns an invalid value for one that the browser ignores', () => {
    expect(maskValue('color', 'url(a b)')).toBe('!')
    expect(maskValue('color', 'red;background:url(a.png)')).toBe('!')
  })
})

describe('rewriteCssUrls without a placeholder', () => {
  const clean = (css: string) =>
    rewriteCssUrls(css, {
      cleanUrl: (url) => cleanStylesheetUrl(url, [/.+/u], 'https://app.test/reset?token=marker&next=/home', undefined),
      elementReference: () => undefined,
      placeholder: undefined,
    })

  it('removes what a relative URL inherits from the page and keeps the rest', () => {
    expect(clean('.a{background:url(https://app.test/reset?token=marker&next=/a.png)}')).toBe(
      '.a{background:url("https://app.test/reset")}'
    )
    expect(clean('.a{background:url(https://app.test/reset?token=marker)}')).toBe('.a{background:url("https://app.test/reset")}')
    expect(clean('.a{background:url(https://alice:marker@app.test/a.png)}')).toBe('.a{background:url("https://app.test/a.png")}')
    expect(clean('.a{content:"url(https://app.test/reset?token=marker&next=/a.png)"}')).toBe('.a{content:""}')
    expect(clean('/* url(https://app.test/reset?token=marker&next=/a.png) */')).toBe('/**/')
  })

  it('drops a value where an escape joins a word with a resolved URL', () => {
    expect(clean('.a{color:red;background:re\\64 url(https://alice:marker@app.test/a.png)}')).toBe('.a{color:red;background:!}')
    expect(clean('.a{--x:--a\\64 url(https://alice:marker@app.test/a.png)}')).toBe('.a{--x:!}')
    expect(clean('.a{width:--my-url(https://app.test/1px)}')).toBe('.a{width:!}')
    expect(clean('.a{width:--my-url("https://cdn.test/a.png")}')).toBe('.a{width:--my-url("https://cdn.test/a.png")}')
    expect(clean('.a{width:--my-url(1px)}')).toBe('.a{width:--my-url(1px)}')
  })

  it('keeps embedded content of any length', () => {
    const css = `@import url("data:text/css,${'a'.repeat(5_000)}");@font-face{src:url(data:font/woff2;base64,${'A'.repeat(5_000)})}`
    expect(clean(css)).toBe(css)
  })

  it('keeps URLs that hold nothing from the page', () => {
    const css =
      '/* note */@import url(https://fonts.test/css2?family=Inter:wght@400&display=swap);@font-face{src:url("a.eot?#iefix"),url(https://cdn.test/a.woff?v=4)}' +
      '.a{background:url(photo.png?w=20) , url(data:image/png;base64,AA==);--x:"/a.png?b=1"}'
    expect(clean(css)).toBe(css)
  })
})

describe('random stylesheet text', () => {
  // A small generator with a fixed seed, so a failure repeats.
  function generator(seed: number): (limit: number) => number {
    let state = seed
    return (limit) => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7f_ff_ff_ff
      return (state >>> 8) % limit
    }
  }
  const URLS = ['https://cdn.test/MARK.png?s=1', '/files/MARK.png', 'uploads/my MARK.png', '../MARK.svg#x']
  const NOISE = [
    ...['{', '}', '(', ')', '[', ']', ';', ':', ',', ' ', '\n', '"', "'", '\\', '\\64 ', '/*', '*/', '#', '@', '-', '1', '!'],
    ...['red', 'var(', 'if(', 'image-set(', '--x:', '\\--y:', '.a{', '}.b{', 'color:', '@media (a){', '@supports (', '/* rr_split */'],
    ...['format("woff")', '"text"', 'url(', 'url("', '@import ', '@font-face', 'src:', "url('data:image/png,A')", 'U+26??'],
  ]

  it('never keeps an image URL that starts a url() or a string, whatever surrounds it', () => {
    const random = generator(20_261)
    const unmasked: string[] = []
    for (let run = 0; run < 20_000; run++) {
      const noise = (count: number) => Array.from({ length: count }, () => NOISE[random(NOISE.length)]).join('')
      const url = URLS[random(URLS.length)] ?? ''
      const quote = ['"', "'"][random(2)] ?? ''
      const token = [`url(${quote}${url}${quote})`, `image-set(${quote}${url}${quote} 1x)`, `--z:${quote}${url}${quote}`][random(3)] ?? ''
      const at = random(token.length)
      const split = random(3) === 0 ? `${token.slice(0, at)}/* rr_split */${token.slice(at)}` : token
      const css = `${noise(random(8))}${split}${noise(random(8))}`
      // These are the contexts that keep a URL, and an open `data:` URL can hold any text.
      if (/@import|@font-face|data:/u.test(css)) {
        continue
      }
      if (mask(css).split('/* rr_split */').join('').includes('MARK')) {
        unmasked.push(css)
      }
    }
    expect(unmasked.slice(0, 5)).toEqual([])
  })

  it.each([
    ['nested functions', (count: number) => `--a:${'var('.repeat(count)}${'"" '.repeat(count)}`],
    ['comments', (count: number) => `--a:${'/**/'.repeat(count)}${'"?" '.repeat(count)}`],
    ['question marks', (count: number) => `--a:"${'?'.repeat(count * 4)}"`],
    ['spaces', (count: number) => `--a:url(a${' '.repeat(count * 4)}`],
    ['broken URLs', (count: number) => `--a:${'url(a b'.repeat(count)}`],
    ['text nodes', (count: number) => '.a{background:url(a)}/* rr_split */'.repeat(count)],
  ])('reads long text with many %s in proportion to its length', (_name, make) => {
    const time = (css: string): number => {
      const durations = Array.from({ length: 5 }, () => {
        const start = performance.now()
        mask(css)
        return performance.now() - start
      })
      return Math.min(...durations)
    }
    time(make(1_000))
    // For 16 times the text. The margin allows for a busy machine.
    expect(time(make(32_000))).toBeLessThan(80 * Math.max(time(make(2_000)), 0.05))
  })
})
