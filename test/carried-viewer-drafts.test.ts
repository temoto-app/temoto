/**
 * TODO 1337 item 3: carrying the viewer's unsaved drafts over a restart for an update (ARCHITECTURE 8.5).
 * `CarriedViewerDraftsStore` (where they are kept: write / hand back / acknowledge / call off / expire / limits / values a later build wrote), the viewer's part
 * of `CarriedDraftsService`'s collect (merged per file, checked against main's registry), and the renderer's collect / restore. No model, no electron.
 */
import { describe, expect, it, vi } from 'vitest'
import { CARRIED_VIEWER_DRAFTS_MAX_AGE_MS, CarriedViewerDraftsStore, mergeFiles } from '../src/main/update/carried-viewer-drafts.js'
import { CarriedDraftsService, type CarriedDraftsTarget } from '../src/main/update/carried-drafts.js'
import { UPDATE_CARRIED_DRAFTS, UPDATE_CARRIED_VIEWER_DRAFTS, type SettingKey } from '../src/common/settings-keys.js'
import {
  CARRIED_VIEWER_DRAFT_MAX_BYTES,
  CARRIED_VIEWER_DRAFTS_MAX_ENTRIES,
  parseCarriedViewerDrafts,
  type CarriedDraftsReply,
  type CarriedViewerDrafts
} from '../src/shared/update.js'
import {
  collectCarriedDrafts,
  installCarriedDrafts,
  mergeRestoredViewerDrafts,
  whenCarriedDraftsRestored
} from '../src/renderer/src/carried-drafts.js'
import { restoreDraft } from '../src/renderer/src/viewer-drafts.js'

class MemorySettings {
  readonly values = new Map<string, string>()
  failWrites = false
  readTyped<T>(def: SettingKey<T>): T {
    return def.parse(this.values.get(def.key) ?? null)
  }
  writeTyped<T>(def: SettingKey<T>, value: T): void {
    if (this.failWrites) throw new Error('disk full')
    this.values.set(def.key, def.serialize(value))
  }
  raw(def: { readonly key: string }): unknown {
    const raw = this.values.get(def.key)
    return raw === undefined || raw === '' ? null : JSON.parse(raw)
  }
}

const A = 'file:///Work/A.md'
const B = 'file:///Work/B.md'
const files: CarriedViewerDrafts = { [A]: { text: 'edited A', baseMtimeMs: 100 } }

function store(settings = new MemorySettings(), now = { value: 1_000_000 }) {
  let token = 0
  const make = (): CarriedViewerDraftsStore =>
    new CarriedViewerDraftsStore({ settings, now: () => now.value, newToken: () => `tok-${++token}` })
  return { settings, now, make }
}

describe('narrowing the viewer drafts that cross the boundary', () => {
  it('accepts the table shape and refuses anything else (unknown fields, bad mtimes, over the limits)', () => {
    expect(parseCarriedViewerDrafts(files)).toEqual(files)
    expect(parseCarriedViewerDrafts({ [A]: { text: '', baseMtimeMs: 0 } })).toEqual({ [A]: { text: '', baseMtimeMs: 0 } })
    expect(parseCarriedViewerDrafts([])).toBeNull()
    expect(parseCarriedViewerDrafts({ [A]: { text: 'x', baseMtimeMs: Number.NaN } })).toBeNull()
    expect(parseCarriedViewerDrafts({ [A]: { text: 'x', baseMtimeMs: 1, extra: true } })).toBeNull()
    expect(parseCarriedViewerDrafts({ '': { text: 'x', baseMtimeMs: 1 } })).toBeNull()
    expect(parseCarriedViewerDrafts({ [A]: { text: 'x'.repeat(CARRIED_VIEWER_DRAFT_MAX_BYTES + 1), baseMtimeMs: 1 } })).toBeNull()
    const many: Record<string, { text: string; baseMtimeMs: number }> = {}
    for (let i = 0; i <= CARRIED_VIEWER_DRAFTS_MAX_ENTRIES; i += 1) many[`file:///f${i}`] = { text: 'x', baseMtimeMs: 1 }
    expect(parseCarriedViewerDrafts(many)).toBeNull()
    // The total: five files under the per-file limit, together over 4 MB.
    const big: Record<string, { text: string; baseMtimeMs: number }> = {}
    for (let i = 0; i < 5; i += 1) big[`file:///big${i}`] = { text: 'x'.repeat(CARRIED_VIEWER_DRAFT_MAX_BYTES - 10), baseMtimeMs: 1 }
    expect(parseCarriedViewerDrafts(big)).toBeNull()
  })

  it('merges the same file once (folded), and refuses the same file with a different draft', () => {
    expect(mergeFiles([files, { 'file:///work/a.md': { text: 'edited A', baseMtimeMs: 100 } }])).toEqual(files)
    expect(mergeFiles([files, { 'file:///work/a.md': { text: 'other', baseMtimeMs: 100 } }])).toBeNull()
    expect(mergeFiles([files, { [A]: { text: 'edited A', baseMtimeMs: 200 } }])).toBeNull()
    expect(mergeFiles([files, { [B]: { text: 'b', baseMtimeMs: 1 } }])).toEqual({ ...files, [B]: { text: 'b', baseMtimeMs: 1 } })
  })
})

describe('CarriedViewerDraftsStore (main)', () => {
  it('writes only the one key in the encrypted settings, hands it to the first window, and removes it only after that window acknowledges', () => {
    const s = store()
    const first = s.make()
    first.start()
    expect(first.carry(files)).toBe(true)
    expect([...s.settings.values.keys()]).toEqual([UPDATE_CARRIED_VIEWER_DRAFTS.key])
    expect(s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).toEqual({ v: 1, savedAt: 1_000_000, files })
    // The next launch.
    const next = s.make()
    next.start()
    const handout = next.take(7)
    expect(handout).toEqual({ token: 'tok-1', drafts: files })
    // Only once: another window gets nothing.
    expect(next.take(8)).toBeNull()
    // Still stored until the acknowledgement (a wrong window or token is ignored).
    next.ack(8, 'tok-1')
    next.ack(7, 'nope')
    expect(s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).not.toBeNull()
    next.ack(7, 'tok-1')
    expect(s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).toBeNull()
  })

  it('a window that goes away before acknowledging leaves the drafts to the next window; a crash before the acknowledgement offers them again at the next launch', () => {
    const s = store()
    const first = s.make()
    expect(first.carry(files)).toBe(true)
    const next = s.make()
    next.start()
    expect(next.take(7)).not.toBeNull()
    next.windowGone(7)
    expect(next.take(9)?.drafts).toEqual(files)
    // Crash: no acknowledgement, no stop.
    const again = s.make()
    again.start()
    expect(again.take(1)?.drafts).toEqual(files)
  })

  it('drops a copy nobody took after 7 days (only the count is logged), and keeps a younger one', () => {
    const s = store()
    s.make().carry(files)
    s.now.value += CARRIED_VIEWER_DRAFTS_MAX_AGE_MS - 1
    const young = s.make()
    young.start()
    expect(young.take(1)).not.toBeNull()
    s.now.value += 2
    const old = s.make()
    old.start()
    expect(old.take(1)).toBeNull()
    expect(s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).toBeNull()
  })

  it('discard removes only what this run wrote for the restart: an untaken copy of the previous launch stays', () => {
    const s = store()
    s.make().carry(files)
    const next = s.make()
    next.start()
    // No window took it (no window yet); a restart carries it along with what the windows hold now, then is called off.
    expect(next.carry({ [B]: { text: 'b', baseMtimeMs: 1 } })).toBe(true)
    expect(Object.keys((s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS) as { files: object }).files).sort()).toEqual([A, B])
    next.discard()
    expect(s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).toEqual({ v: 1, savedAt: 1_000_000, files })
    // A run that wrote nothing removes nothing.
    const third = s.make()
    third.start()
    third.discard()
    expect(s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).toEqual({ v: 1, savedAt: 1_000_000, files })
  })

  it('an untaken copy that differs from what a window now holds for the same file is not carried (neither is dropped)', () => {
    const s = store()
    s.make().carry(files)
    const next = s.make()
    next.start()
    expect(next.carry({ [A]: { text: 'typed after the restart', baseMtimeMs: 100 } })).toBe(false)
    expect(s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).toEqual({ v: 1, savedAt: 1_000_000, files })
    // Once a window has it, its own table is what counts.
    next.take(3)
    expect(next.carry({ [A]: { text: 'typed after the restart', baseMtimeMs: 100 } })).toBe(true)
  })

  it('a carry over the limits, or whose write fails, writes nothing and says no', () => {
    const s = store()
    const st = s.make()
    st.start()
    expect(st.carry({ [A]: { text: 'x'.repeat(CARRIED_VIEWER_DRAFT_MAX_BYTES + 1), baseMtimeMs: 1 } })).toBe(false)
    expect(s.settings.values.size).toBe(0)
    s.settings.failWrites = true
    expect(st.carry(files)).toBe(false)
  })

  it('carrying nothing writes nothing; carrying nothing after a copy was written in this run removes it', () => {
    const s = store()
    const st = s.make()
    st.start()
    expect(st.carry({})).toBe(true)
    expect(s.settings.values.size).toBe(0)
    st.carry(files)
    expect(st.carry({})).toBe(true)
    expect(s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).toBeNull()
  })

  it('keeps a value a later build wrote (it cannot read it) and writes it along; a build that reads it gets it back', () => {
    const s = store()
    const later = { v: 2, savedAt: 1_000_000, files: { something: 'new' } }
    s.settings.values.set(UPDATE_CARRIED_VIEWER_DRAFTS.key, JSON.stringify(later))
    const st = s.make()
    st.start()
    expect(st.take(1)).toBeNull()
    // Not removed by reading it.
    expect(s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).toEqual(later)
    // A carry of this run keeps it in `unread`.
    expect(st.carry(files)).toBe(true)
    expect(s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).toEqual({ v: 1, savedAt: 1_000_000, files, unread: [later] })
    // Called off: what was written goes, the unread value stays.
    st.discard()
    expect(s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).toEqual({ v: 1, savedAt: 1_000_000, files: {}, unread: [later] })
    // A value that is not even JSON is kept too.
    s.settings.values.set(UPDATE_CARRIED_VIEWER_DRAFTS.key, '{broken')
    const broken = s.make()
    broken.start()
    expect(broken.carry(files)).toBe(true)
    expect((s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS) as { unread: unknown[] }).unread).toEqual(['{broken'])
  })

  it('an unread value with a readable time also expires after 7 days', () => {
    const s = store()
    s.settings.values.set(UPDATE_CARRIED_VIEWER_DRAFTS.key, JSON.stringify({ v: 2, savedAt: 1_000_000, files: {} }))
    s.now.value += CARRIED_VIEWER_DRAFTS_MAX_AGE_MS + 1
    s.make().start()
    expect(s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).toBeNull()
  })

  it('a failed removal is retried at shutdown; nothing is written after stop', () => {
    const s = store()
    s.make().carry(files)
    const next = s.make()
    next.start()
    next.take(1)
    s.settings.failWrites = true
    next.ack(1, 'tok-1')
    s.settings.failWrites = false
    expect(s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).not.toBeNull()
    next.stop()
    expect(s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).toBeNull()
    expect(next.carry(files)).toBe(false)
    expect(s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).toBeNull()
  })
})

describe('CarriedViewerDraftsStore: the orders of take / ack / carry / discard never lose a draft (review of 1337 item 3)', () => {
  const both: CarriedViewerDrafts = { ...files, [B]: { text: 'b', baseMtimeMs: 1 } }
  type Step = 'take7' | 'take8' | 'gone7' | 'ack7' | 'ack8' | 'carryEmpty' | 'carryA' | 'carryB' | 'carryAB' | 'discard'
  /**
   * The previous launch left `files` (A). Window 7 (and 8) of this launch; "carryX" is a collect whose windows answer with X (empty = the window has not put
   * the handout into its table yet). `restart` = what the launch after the restart gets; `kept` = what stays stored when there is no restart.
   */
  const cases: readonly { readonly name: string; readonly steps: readonly Step[]; readonly restart?: CarriedViewerDrafts; readonly kept?: CarriedViewerDrafts | null }[] = [
    { name: 'take, ack, carry', steps: ['take7', 'ack7', 'carryAB'], restart: both },
    { name: 'take, carry, late ack (the reported loss)', steps: ['take7', 'carryAB', 'ack7'], restart: both },
    { name: 'take, carry before the window put it in its table, ack', steps: ['take7', 'carryEmpty', 'ack7'], restart: files },
    { name: 'take, carry of the window\'s other file only, ack', steps: ['take7', 'carryB', 'ack7'], restart: both },
    { name: 'carry while untaken, take, ack', steps: ['carryB', 'take7', 'ack7'], restart: both },
    { name: 'take by a window that goes away, take by the next, carry, late ack of the first, ack', steps: ['take7', 'gone7', 'take8', 'carryA', 'ack7', 'ack8'], restart: files },
    { name: 'take, carry, ack, a second collect after A was saved', steps: ['take7', 'carryAB', 'ack7', 'carryB'], restart: { [B]: both[B]! } },
    { name: 'take, carry, discard, ack: the window holds them, nothing stays', steps: ['take7', 'carryAB', 'discard', 'ack7'], kept: null },
    { name: 'take, carry, discard: the unacknowledged copy stays', steps: ['take7', 'carryAB', 'discard'], kept: files },
    { name: 'take, carry, ack, discard: the window holds them, nothing stays', steps: ['take7', 'carryAB', 'ack7', 'discard'], kept: null },
    { name: 'take, carry, discard, carry again, ack', steps: ['take7', 'carryAB', 'discard', 'carryAB', 'ack7'], restart: both },
    { name: 'carry while untaken, discard: the untaken copy stays', steps: ['carryB', 'discard'], kept: files }
  ]

  for (const c of cases) {
    it(c.name, () => {
      const s = store()
      s.make().carry(files)
      s.now.value += 1_000
      const st = s.make()
      st.start()
      const tokens = new Map<number, string>()
      for (const step of c.steps) {
        if (step === 'take7' || step === 'take8') {
          const view = step === 'take7' ? 7 : 8
          const handout = st.take(view)
          expect(handout).not.toBeNull()
          tokens.set(view, handout!.token)
        } else if (step === 'gone7') st.windowGone(7)
        else if (step === 'ack7') st.ack(7, tokens.get(7))
        else if (step === 'ack8') st.ack(8, tokens.get(8))
        else if (step === 'discard') st.discard()
        else {
          const table = step === 'carryEmpty' ? {} : step === 'carryA' ? files : step === 'carryB' ? { [B]: both[B]! } : both
          expect(st.carry(table)).toBe(true)
        }
      }
      if (c.restart !== undefined) {
        st.stop()
        const after = s.make()
        after.start()
        expect(after.take(1)?.drafts).toEqual(c.restart)
      } else {
        const stored = s.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS) as { files: CarriedViewerDrafts } | null
        expect(stored === null ? null : stored.files).toEqual(c.kept)
      }
    })
  }
})

describe('CarriedDraftsService with the viewer part', () => {
  function harness(options: {
    readonly replies: Record<number, CarriedDraftsReply>
    readonly viewerUris?: Record<number, string[]>
    readonly composerThreads?: Record<number, string[]>
    readonly hasDrafts?: () => boolean
    readonly settings?: MemorySettings
  }) {
    const settings = options.settings ?? new MemorySettings()
    const viewer = new CarriedViewerDraftsStore({ settings, now: () => 5 })
    // eslint-disable-next-line prefer-const -- assigned after the targets that refer to it
    let service!: CarriedDraftsService
    const targets: CarriedDraftsTarget[] = Object.keys(options.replies).map((key) => {
      const id = Number(key)
      return { id, send: (request) => queueMicrotask(() => service.submit(id, request.id, options.replies[id])) }
    })
    service = new CarriedDraftsService({
      settings,
      viewer,
      targets: () => targets,
      hasDrafts: options.hasDrafts ?? (() => true),
      inspect: (viewId) => ({
        composerThreads: new Set(options.composerThreads?.[viewId] ?? []),
        viewerUris: new Set(options.viewerUris?.[viewId] ?? [])
      }),
      holdThreads: () => () => undefined,
      timeoutMs: 20,
      newId: () => 'req'
    })
    return { service, settings, viewer }
  }
  const empty = { composer: {} }

  it('stores the viewer drafts of all windows under their own key (merged per file), the Composer text under its key', async () => {
    const h = harness({
      replies: {
        1: { carriable: true, drafts: { composer: { t1: 'hi' } }, viewer: files },
        2: { carriable: true, drafts: empty, viewer: { 'file:///work/a.md': files[A]!, [B]: { text: 'b', baseMtimeMs: 2 } } }
      },
      viewerUris: { 1: ['file:///work/a.md'], 2: ['file:///work/a.md', 'file:///work/b.md'] },
      composerThreads: { 1: ['t1'] }
    })
    await expect(h.service.carryBeforeRestart()).resolves.toBe(true)
    expect(Object.keys((h.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS) as { files: object }).files).sort()).toEqual([A, B])
    expect(h.settings.raw(UPDATE_CARRIED_DRAFTS)).toEqual({ savedAt: expect.any(Number), drafts: { composer: { t1: 'hi' } } })
  })

  it('says "viewer" (nothing written) for two windows with different drafts of one file, a table over the limits, or a file main knows of that the reply left out', async () => {
    const conflict = harness({
      replies: {
        1: { carriable: true, drafts: empty, viewer: files },
        2: { carriable: true, drafts: empty, viewer: { [A]: { text: 'other', baseMtimeMs: 100 } } }
      }
    })
    await expect(conflict.service.carryBeforeRestart()).resolves.toBe('viewer')
    expect(conflict.settings.values.size).toBe(0)
    const limits = harness({ replies: { 1: { carriable: false, blocked: 'viewer' } } })
    await expect(limits.service.carryBeforeRestart()).resolves.toBe('viewer')
    const missing = harness({ replies: { 1: { carriable: true, drafts: empty, viewer: files } }, viewerUris: { 1: ['file:///work/a.md', 'file:///work/b.md'] } })
    await expect(missing.service.carryBeforeRestart()).resolves.toBe('viewer')
    expect(missing.settings.values.size).toBe(0)
    const invalid = harness({ replies: { 1: { carriable: true, drafts: empty, viewer: { [A]: { text: 1 } } } as unknown as CarriedDraftsReply } })
    await expect(invalid.service.carryBeforeRestart()).resolves.toBe('viewer')
  })

  it('a Composer failure (attachments) still says false, and discard removes the viewer part written by this run', async () => {
    const attach = harness({ replies: { 1: { carriable: false } } })
    await expect(attach.service.carryBeforeRestart()).resolves.toBe(false)
    // main's registry is folded (`DraftConflictTracker.foldedUrisOf`).
    const h = harness({ replies: { 1: { carriable: true, drafts: empty, viewer: files } }, viewerUris: { 1: ['file:///work/a.md'] } })
    await expect(h.service.carryBeforeRestart()).resolves.toBe(true)
    expect(h.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).not.toBeNull()
    h.service.discard()
    expect(h.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).toBeNull()
  })

  it('without a viewer store, a window holding viewer drafts cannot be carried', async () => {
    const settings = new MemorySettings()
    const holder: { service?: CarriedDraftsService } = {}
    const service = new CarriedDraftsService({
      settings,
      targets: () => [
        {
          id: 1,
          send: (request) =>
            queueMicrotask(() => holder.service?.submit(1, request.id, { carriable: true, drafts: empty, viewer: files }))
        }
      ],
      hasDrafts: () => true,
      inspect: () => ({ composerThreads: new Set() }),
      holdThreads: () => () => undefined,
      timeoutMs: 20
    })
    holder.service = service
    await expect(service.carryBeforeRestart()).resolves.toBe('viewer')
  })

  // Review of 1337 item 3: the idle restart collects twice (the idle tick, then the quit). The second always replaces the first.
  it('a second collect with no Composer text left removes the Composer copy of the first (text sent or cleared in between does not come back)', async () => {
    const replies: Record<number, CarriedDraftsReply> = { 1: { carriable: true, drafts: { composer: { T: 'abc' } }, viewer: files } }
    const h = harness({ replies, viewerUris: { 1: ['file:///work/a.md'] } })
    await expect(h.service.carryBeforeRestart()).resolves.toBe(true)
    expect(h.settings.raw(UPDATE_CARRIED_DRAFTS)).toEqual({ savedAt: expect.any(Number), drafts: { composer: { T: 'abc' } } })
    // T's text was sent; the viewer draft is still there.
    replies[1] = { carriable: true, drafts: empty, viewer: files }
    await expect(h.service.carryBeforeRestart()).resolves.toBe(true)
    expect(h.settings.raw(UPDATE_CARRIED_DRAFTS)).toBeNull()
    expect(h.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).not.toBeNull()
    // A later discard does not write anything back for the Composer.
    h.service.discard()
    expect(h.settings.raw(UPDATE_CARRIED_DRAFTS)).toBeNull()
  })

  it('a second collect with no drafts at all (the shortcut) removes both copies of the first', async () => {
    let drafts = true
    const h = harness({
      replies: { 1: { carriable: true, drafts: { composer: { T: 'abc' } }, viewer: files } },
      viewerUris: { 1: ['file:///work/a.md'] },
      hasDrafts: () => drafts
    })
    await expect(h.service.carryBeforeRestart()).resolves.toBe(true)
    drafts = false
    await expect(h.service.carryBeforeRestart()).resolves.toBe(true)
    expect(h.settings.raw(UPDATE_CARRIED_DRAFTS)).toBeNull()
    expect(h.settings.raw(UPDATE_CARRIED_VIEWER_DRAFTS)).toBeNull()
  })

  it('the Composer copy the previous launch left untaken is carried along, survives take and discard in any order, and blocks on a different text', async () => {
    const previous = () => {
      const settings = new MemorySettings()
      settings.writeTyped(UPDATE_CARRIED_DRAFTS, { savedAt: 42, drafts: { composer: { T0: 'old' } } })
      return settings
    }
    // carry while untaken -> the restart copy holds both; take afterwards leaves it (the window's text of the restart is in it).
    const a = harness({ replies: { 1: { carriable: true, drafts: { composer: { T1: 'new' } } } }, settings: previous() })
    a.service.start()
    await expect(a.service.carryBeforeRestart()).resolves.toBe(true)
    expect(a.settings.raw(UPDATE_CARRIED_DRAFTS)).toEqual({ savedAt: expect.any(Number), drafts: { composer: { T1: 'new', T0: 'old' } } })
    expect(a.service.take()).toEqual({ composer: { T0: 'old' } })
    expect(a.settings.raw(UPDATE_CARRIED_DRAFTS)).toEqual({ savedAt: expect.any(Number), drafts: { composer: { T1: 'new', T0: 'old' } } })
    // ...and a discard after the take removes it (the window holds T0 now).
    a.service.discard()
    expect(a.settings.raw(UPDATE_CARRIED_DRAFTS)).toBeNull()
    // carry, discard before any take -> the untaken copy is written back as it was.
    const b = harness({ replies: { 1: { carriable: true, drafts: { composer: { T1: 'new' } } } }, settings: previous() })
    b.service.start()
    await b.service.carryBeforeRestart()
    b.service.discard()
    expect(b.settings.raw(UPDATE_CARRIED_DRAFTS)).toEqual({ savedAt: 42, drafts: { composer: { T0: 'old' } } })
    // A window holding a different text for the untaken thread: nothing is carried, the untaken copy stays.
    const c = harness({ replies: { 1: { carriable: true, drafts: { composer: { T0: 'typed again' } } } }, settings: previous() })
    c.service.start()
    await expect(c.service.carryBeforeRestart()).resolves.toBe(false)
    expect(c.settings.raw(UPDATE_CARRIED_DRAFTS)).toEqual({ savedAt: 42, drafts: { composer: { T0: 'old' } } })
  })
})

describe('the renderer side', () => {
  const sources = { drafts: {}, attachments: {} }

  it('answers with the viewer table (the shape of the draft table), or blocked: viewer over the limits', () => {
    expect(collectCarriedDrafts({ ...sources, viewerDrafts: files })).toEqual({ carriable: true, drafts: { composer: {} }, viewer: files })
    expect(collectCarriedDrafts({ ...sources, viewerDrafts: {} })).toEqual({ carriable: true, drafts: { composer: {} } })
    expect(
      collectCarriedDrafts({ ...sources, viewerDrafts: { [A]: { text: 'x'.repeat(CARRIED_VIEWER_DRAFT_MAX_BYTES + 1), baseMtimeMs: 1 } } })
    ).toEqual({ carriable: false, blocked: 'viewer' })
  })

  it('restores into the table without overwriting a draft the window already holds', () => {
    const current = { [A]: { text: 'mine', baseMtimeMs: 5 } }
    expect(mergeRestoredViewerDrafts(current, { ...files, [B]: { text: 'b', baseMtimeMs: 1 } })).toEqual({ ...current, [B]: { text: 'b', baseMtimeMs: 1 } })
    expect(mergeRestoredViewerDrafts(current, files)).toBe(current)
  })

  it('takes the carried drafts at install, puts them in the table, then acknowledges; a viewer waits for that', async () => {
    let table: Record<string, { text: string; baseMtimeMs: number }> = {}
    const order: string[] = []
    const gate: { release: (() => void) | null } = { release: null }
    const api = {
      takeCarriedViewerDrafts: vi.fn(
        () =>
          new Promise<{ token: string; drafts: CarriedViewerDrafts }>((resolve) => {
            gate.release = () => resolve({ token: 'tok', drafts: files })
          })
      ),
      ackCarriedViewerDrafts: vi.fn(async (token: string) => {
        order.push(`ack:${token}`)
      })
    }
    installCarriedDrafts(api, {
      sources: () => ({ ...sources, viewerDrafts: table }),
      apply: () => undefined,
      applyViewer: (next) => {
        order.push('apply')
        table = { ...next }
      }
    })
    let waited = false
    const waiting = whenCarriedDraftsRestored().then(() => {
      waited = true
    })
    await Promise.resolve()
    expect(waited).toBe(false)
    gate.release?.()
    await waiting
    expect(table).toEqual(files)
    expect(order).toEqual(['apply', 'ack:tok'])
  })

  it('does not acknowledge a handout it cannot read (the stored copy stays for a later launch)', async () => {
    const ack = vi.fn(async () => undefined)
    const applyViewer = vi.fn()
    installCarriedDrafts(
      { takeCarriedViewerDrafts: async () => ({ token: 't', drafts: { [A]: { text: 1 } } as unknown as CarriedViewerDrafts }), ackCarriedViewerDrafts: ack },
      { sources: () => sources, apply: () => undefined, applyViewer }
    )
    await whenCarriedDraftsRestored()
    expect(applyViewer).not.toHaveBeenCalled()
    expect(ack).not.toHaveBeenCalled()
  })

  it('restored drafts go through the existing restore-on-open: the same version shows the draft, a file changed during the restart shows the conflict band', () => {
    const stored = files[A]!
    const same = restoreDraft(stored, { kind: 'text', text: 'disk', mtimeMs: 100 } as never)
    expect(same).toMatchObject({ draft: 'edited A', conflict: false })
    const changed = restoreDraft(stored, { kind: 'text', text: 'changed outside', mtimeMs: 300 } as never)
    expect(changed).toMatchObject({ draft: 'edited A', conflict: true })
    expect(changed.resource).toMatchObject({ mtimeMs: 100 })
    // A file that is gone (read error) keeps the draft in the table: never dropped silently.
    const gone = restoreDraft(stored, { kind: 'error', message: 'not-found' } as never)
    expect(gone).toMatchObject({ draft: null, forget: false })
  })
})
