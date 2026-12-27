/**
 * What the HTML of `htmlToPdf` may load (TODO 1523, ARCHITECTURE.md 7.6.11): every known way out, one by one. Pure functions, no file is touched.
 * The file side (links, exclusions) is in `test/html-to-pdf.test.ts`; the real window is in smoke:full.
 */
import { describe, expect, it } from 'vitest'
import {
  ANSWER_HEADERS,
  assetContentType,
  blockedUrlOf,
  decodeHtml,
  isHtmlPath,
  isPdfPath,
  judgeRequest,
  localPathOf,
  neutralizeHtml
} from '../src/main/export/html-pdf-policy.js'

const DOC = { path: '/w/doc/report.html', folders: ['/w/doc'] }
const kind = (url: string, type: string): string => judgeRequest(url, type, DOC).kind

describe('judgeRequest: what passes', () => {
  it('passes the document itself', () => {
    expect(kind('file:///w/doc/report.html', 'mainFrame')).toBe('document')
  })

  it('passes images, stylesheets and fonts under the folder', () => {
    expect(judgeRequest('file:///w/doc/a.png', 'image', DOC)).toEqual({ kind: 'asset', path: '/w/doc/a.png' })
    expect(kind('file:///w/doc/css/a.css', 'stylesheet')).toBe('asset')
    expect(kind('file:///w/doc/fonts/a.woff2', 'font')).toBe('asset')
    expect(judgeRequest('file:///w/doc/%E5%9B%B3%20%231.svg?v=2#x', 'image', DOC)).toEqual({ kind: 'asset', path: '/w/doc/図 #1.svg' })
  })

  it('passes data: URLs of the same kind only', () => {
    expect(kind('data:image/png;base64,AAAA', 'image')).toBe('data')
    expect(kind('data:text/css,a{}', 'stylesheet')).toBe('data')
    expect(kind('data:font/woff2;base64,AAAA', 'font')).toBe('data')
    expect(kind('data:text/html,<b>x</b>', 'image')).toBe('refused')
    expect(kind('data:image/svg+xml,<svg/>', 'subFrame')).toBe('refused')
    expect(kind('data:text/html,x', 'mainFrame')).toBe('refused')
  })
})

describe('judgeRequest: every way out is refused', () => {
  const outside: Readonly<Record<string, string>> = {
    'an http URL': 'http://x.example/a.png',
    'an https URL': 'https://x.example/a.png',
    'a websocket': 'wss://x.example/a.png',
    'an ftp URL': 'ftp://x.example/a.png',
    'a file outside the folder': 'file:///w/other.png',
    'dot segments': 'file:///w/doc/../other.png',
    'encoded dot segments': 'file:///w/doc/%2e%2e/other.png',
    'an encoded slash': 'file:///w/doc/..%2fother.png',
    'an encoded NUL': 'file:///w/doc/a%00.png',
    'a sibling folder with the same beginning': 'file:///w/doc2/a.png',
    'another spelling of the folder': 'file:///W/Doc/a.png',
    'a host in a file URL': 'file://x.example/w/doc/a.png',
    'the folder itself': 'file:///w/doc/',
    'a blob': 'blob:file:///6a1f',
    'a filesystem URL': 'filesystem:file:///temporary/a.png',
    'about:': 'about:blank',
    'javascript:': 'javascript:alert(1)',
    'an app scheme': 'aios-res://local/w/doc/a.png',
    'something that is not a URL': 'a.png'
  }
  for (const [name, url] of Object.entries(outside)) {
    it(`refuses ${name}`, () => {
      for (const type of ['image', 'stylesheet', 'font', 'mainFrame', 'subFrame', 'other']) expect(kind(url, type), type).toBe('refused')
    })
  }

  it('refuses every resource type that is not an image, a stylesheet or a font', () => {
    for (const type of ['subFrame', 'object', 'script', 'xhr', 'ping', 'cspReport', 'media', 'webSocket', 'other', '', 'constructor', '__proto__']) {
      expect(kind('file:///w/doc/a.png', type), type).toBe('refused')
      expect(kind('data:image/png;base64,AAAA', type), type).toBe('refused')
    }
  })

  it('refuses a file of another kind than the one asked for', () => {
    expect(kind('file:///w/doc/a.css', 'image')).toBe('refused')
    expect(kind('file:///w/doc/a.png', 'stylesheet')).toBe('refused')
    for (const name of ['.env', 'id_rsa', 'a.txt', 'a.html', 'a.pdf', 'a.js', 'a']) {
      for (const type of ['image', 'stylesheet', 'font']) expect(kind(`file:///w/doc/${name}`, type), name).toBe('refused')
    }
  })

  it('refuses a navigation to anything but the document (meta refresh, a form, a link)', () => {
    for (const url of ['file:///w/doc/other.html', 'file:///etc/hosts', 'http://x.example/', 'about:srcdoc']) expect(kind(url, 'mainFrame'), url).toBe('refused')
  })
})

describe('localPathOf', () => {
  it('reads plain file URLs only', () => {
    expect(localPathOf('file:///a/b.png')).toBe('/a/b.png')
    expect(localPathOf('file://user:pw@/a/b.png')).toBeNull()
    expect(localPathOf('file:///a//b.png')).toBeNull()
  })
})

describe('neutralizeHtml', () => {
  it('keeps a plainly spelled stylesheet link', () => {
    for (const tag of ['<link rel="stylesheet" href="a.css">', "<LINK href='a.css' rel=stylesheet />", '<link\n  rel="stylesheet"\n  href="a.css"\n  media="print">']) {
      expect(neutralizeHtml(tag)).toEqual({ html: tag, removed: [] })
    }
  })

  it('takes out every other link: a prefetch resolves its host without a request', () => {
    for (const tag of [
      '<link rel=dns-prefetch href=//s.example>',
      '<link rel=preconnect href=//s.example>',
      '<link rel="stylesheet dns-prefetch" href=//s.example>',
      '<link rel=stylesheet rel=dns-prefetch href=//s.example>',
      '<link rel=dns-prefetch rel=stylesheet href=//s.example>',
      '<link rel="&#100;ns-prefetch" href=//s.example>',
      '<link/rel=dns-prefetch/href=//s.example>',
      '<link x="rel=stylesheet"rel=dns-prefetch href=//s.example>',
      '<link =rel=stylesheet rel=dns-prefetch href=//s.example>',
      '<link rel=import href=a.html>',
      '<link rel=manifest href=a.json>',
      '<link href=a.css>',
      '<link'
    ]) {
      const { html, removed } = neutralizeHtml(tag)
      expect(html, tag).not.toMatch(/<link/i)
      expect(removed, tag).toEqual(['link'])
    }
  })

  it('takes out every element that embeds a document, in any case and spelling', () => {
    for (const name of ['iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'portal', 'fencedframe', 'webview', 'controlledframe']) {
      for (const tag of [`<${name} src=x>`, `<${name.toUpperCase()}\tsrc=x>`, `<${name}/src=x>`, `<${name}>`, `<${name}`]) {
        const { html, removed } = neutralizeHtml(tag)
        expect(html, tag).not.toMatch(new RegExp(`<${name}`, 'i'))
        expect(removed, tag).toEqual([name])
      }
    }
  })

  it('takes out an encoded link inside srcdoc with its iframe', () => {
    const { html } = neutralizeHtml('<iframe srcdoc="&lt;link rel=dns-prefetch href=//s.example&gt;"></iframe><p>after</p>')
    expect(html).toBe('<x-iframe srcdoc="&lt;link rel=dns-prefetch href=//s.example&gt;"></x-iframe><p>after</p>')
  })

  it('does not put a removed name back together', () => {
    expect(neutralizeHtml('<ifr<iframe>ame src=x>').html).not.toMatch(/<iframe/i)
    expect(neutralizeHtml('<li<link>nk rel=dns-prefetch>').html).not.toMatch(/<link[ >]/i)
  })

  it('leaves ordinary markup alone', () => {
    const page = '<!doctype html><style>@page{size:A4 landscape}</style><objective>x</objective><linked>y</linked><svg><image href="a.png"/></svg><img src=a.png>'
    expect(neutralizeHtml(page)).toEqual({ html: page, removed: [] })
  })
})

describe('the headers of every answer', () => {
  it('allow no source but file: and data:, no script, frame, form or prefetch', () => {
    const csp = ANSWER_HEADERS['content-security-policy'] ?? ''
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("form-action 'none'")
    expect(csp).not.toMatch(/https?:|\*|script-src|frame-src|connect-src|unsafe-eval/)
    expect(ANSWER_HEADERS['x-dns-prefetch-control']).toBe('off')
    expect(ANSWER_HEADERS['x-content-type-options']).toBe('nosniff')
  })
})

describe('assetContentType', () => {
  it('goes by the bytes, so a renamed text file is no image and no font', () => {
    const text = Buffer.from('SECRET=1\n')
    expect(assetContentType('image', text)).toBeNull()
    expect(assetContentType('font', text)).toBeNull()
    expect(assetContentType('image', Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'))).toBe('image/png')
    expect(assetContentType('font', Buffer.from('wOF2....'))).toBe('font/woff2')
    expect(assetContentType('stylesheet', text)).toBe('text/css')
  })
})

describe('decodeHtml', () => {
  it('reads UTF-8, a byte order mark and a named charset', () => {
    expect(decodeHtml(Buffer.from('<p>表</p>'))).toBe('<p>表</p>')
    expect(decodeHtml(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<p>表</p>', 'utf16le')]))).toBe('<p>表</p>')
    expect(decodeHtml(Buffer.concat([Buffer.from('<meta charset="shift_jis"><p>'), Buffer.from([0x95, 0x5c])]))).toBe('<meta charset="shift_jis"><p>表')
  })

  it('refuses what is not text', () => {
    expect(decodeHtml(Buffer.from([0x3c, 0x00, 0x3e]))).toBeNull()
    expect(decodeHtml(Buffer.from([0x3c, 0xff, 0xfa]))).toBeNull()
    expect(decodeHtml(Buffer.concat([Buffer.from('<meta charset=no-such-charset>'), Buffer.from([0xff])]))).toBeNull()
  })
})

describe('crafted input answers at once', () => {
  const MB = 1024 * 1024
  const fill = (part: string, size: number): string => part.repeat(Math.ceil(size / part.length))
  it('neutralizeHtml is linear in the size', () => {
    for (const part of ['<link ', '<link a="', "<link a='<link b=\"", '<link rel=stylesheet a ', '<iframe', '<link\t\t\t\t', '<link a=b c=d e=f ', '<!--<object']) {
      const small = fill(part, MB)
      const started = performance.now()
      neutralizeHtml(small)
      // Quadratic work on a megabyte would take minutes.
      expect(performance.now() - started, part).toBeLessThan(3000)
    }
    const started = performance.now()
    neutralizeHtml(`<link${' '.repeat(MB)}`)
    neutralizeHtml(`<link a="${'x'.repeat(MB)}`)
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('decodeHtml does not go back over blanks around the charset', () => {
    for (const head of [`${'<meta'.repeat(100)} charset=${' '.repeat(1400)}`, `${'<meta charset='.repeat(150)}`, `<meta charset${' '.repeat(2000)}`]) {
      const started = performance.now()
      expect(decodeHtml(Buffer.concat([Buffer.from(head), Buffer.from([0xff])]))).toBeNull()
      expect(performance.now() - started).toBeLessThan(100)
    }
  })

  it('assetContentType: an image made of empty comments', () => {
    const started = performance.now()
    expect(assetContentType('image', Buffer.from('<!---->'.repeat(500)))).toBeNull()
    expect(performance.now() - started).toBeLessThan(50)
  })
})

describe('names and messages', () => {
  it('only .html / .htm come in and only .pdf goes out', () => {
    expect([isHtmlPath('/a/b.html'), isHtmlPath('/a/b.HTM'), isHtmlPath('/a/b.md'), isHtmlPath('/a/.html')]).toEqual([true, true, false, false])
    expect([isPdfPath('/a/b.pdf'), isPdfPath('/a/b.PDF'), isPdfPath('/a/b.pdf.sh'), isPdfPath('/a/.pdf')]).toEqual([true, true, false, false])
  })

  it('takes the address out of a message about a blocked load', () => {
    expect(blockedUrlOf("Loading the image 'http://x.example/a.png' violates the following Content Security Policy directive")).toBe('http://x.example/a.png')
    expect(blockedUrlOf('hello')).toBeNull()
  })
})
