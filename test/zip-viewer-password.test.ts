/**
 * @vitest-environment jsdom
 *
 * TODO 1540: the password field of `aios.zip`, with the viewer's entry (`main.ts`) loaded as is and only the bridge and `fetch` replaced.
 *
 * The real iframe is `sandbox="allow-scripts"` without `allow-forms`: the browser drops a form submission before any `submit` event. jsdom has no
 * such rule and would submit happily, so the drop is reproduced here: a `submit` event never reaches the viewer's listeners. (The real browser
 * is checked by the smoke:full point `zip-password-by-button-and-enter`.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Blob as NodeBlob } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

type Handler = (event: never) => void
const handlers: Record<string, Handler> = {}
const calls: Array<{ name: string; args: unknown[] }> = []

vi.mock('../plugins/_shared/bridge.js', () => ({
  connect: () =>
    new Proxy(
      {},
      {
        get: (_t, name: string) => {
          if (name.startsWith('on')) return (h: Handler) => void (handlers[name] = h)
          return (...args: unknown[]) => void calls.push({ name, args })
        }
      }
    )
}))

const zip = readFileSync(join(import.meta.dirname, 'fixtures', 'zip-aes256-pw-secret123.zip'))
const URI = 'file:///tmp/locked.zip'
let root: HTMLElement

const dropSubmit = (event: Event): void => {
  event.preventDefault()
  event.stopImmediatePropagation()
}

const input = (): HTMLInputElement => {
  const el = root.querySelector<HTMLInputElement>('.zip-password-input')
  if (el === null) throw new Error('no password field')
  return el
}
const okButton = (): HTMLButtonElement => {
  const el = root.querySelectorAll<HTMLButtonElement>('.zip-password button')[1]
  if (el === undefined) throw new Error('no open button')
  return el
}
const type = (value: string): void => {
  input().value = value
  input().dispatchEvent(new Event('input', { bubbles: true }))
}
const enter = (init: KeyboardEventInit = {}): void => {
  input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }))
}
const opened = (): unknown[][] => calls.filter((c) => c.name === 'openEntry').map((c) => c.args)
const error = (): string => root.querySelector('.zip-password-error')?.textContent ?? ''

beforeEach(async () => {
  vi.resetModules()
  calls.length = 0
  window.addEventListener('submit', dropSubmit, true)
  // jsdom's Blob has no `stream()`, which the inflate step uses.
  vi.stubGlobal('Blob', NodeBlob)
  vi.stubGlobal('fetch', async (_url: string, init?: { headers?: Record<string, string> }) => {
    const range = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('range') ?? '')
    const [from, to] = range === null ? [0, zip.length - 1] : [Number(range[1]), Number(range[2])]
    return new Response(new Uint8Array(zip.subarray(from, to + 1)), {
      status: 206,
      headers: { 'content-range': `bytes ${from}-${to}/${zip.length}` }
    })
  })
  document.body.innerHTML = '<div id="root"></div>'
  root = document.getElementById('root') as HTMLElement
  await import('../plugins/aios.zip/viewer/main.js')
  handlers.onResource?.({
    uri: URI,
    label: 'locked.zip',
    revision: 1,
    resource: { kind: 'binary', resourceUrl: 'aios-res://locked', size: zip.length }
  } as never)
  await vi.waitFor(() => expect(root.querySelector('.zip-open')).not.toBeNull())
  root.querySelector<HTMLButtonElement>('.zip-open')?.click()
})
afterEach(() => {
  window.removeEventListener('submit', dropSubmit, true)
  vi.unstubAllGlobals()
})

describe('the password field without form submission (TODO 1540)', () => {
  it('the open button opens the entry', async () => {
    type('secret123')
    okButton().click()
    await vi.waitFor(() => expect(opened()).toHaveLength(1))
    expect(opened()[0]?.slice(0, 2)).toEqual([URI, 'note.txt'])
    expect(root.querySelector('.zip-password-input')).toBeNull()
  })

  it('Enter in the field opens the entry, once even when it is pressed twice', async () => {
    type('secret123')
    enter()
    enter()
    await vi.waitFor(() => expect(opened()).toHaveLength(1))
  })

  it('a wrong password says so and leaves an empty field to try again', async () => {
    type('nope')
    enter()
    await vi.waitFor(() => expect(error()).not.toBe(''))
    expect(input().value).toBe('')
    expect(opened()).toEqual([])
    type('secret123')
    okButton().click()
    await vi.waitFor(() => expect(opened()).toHaveLength(1))
  })

  it('the Enter that commits an IME conversion and an empty field do nothing', () => {
    enter()
    type('secret123')
    enter({ isComposing: true })
    enter({ keyCode: 229 })
    expect(input().disabled).toBe(false)
    expect(opened()).toEqual([])
  })
})
