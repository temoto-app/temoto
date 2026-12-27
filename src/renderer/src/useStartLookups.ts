/**
 * The two index lookups behind the start screen's input (TODO 1520): file names and contents, both answered by the index process.
 *
 * - Neither runs per keystroke: each waits for a pause. An answer to older words is dropped (every change makes a new request object, and
 *   only the current one may write).
 * - File names share the user's generation with ⌘P: a newer search anywhere stops an older one, which then answers `cancelled`. If ours is
 *   still wanted it is asked again.
 * - The contents search goes without a sequence number, because that number belongs to the Search sidebar of this window (`searchStore`) and
 *   taking one would drop its answer. Instead at most one runs at a time, and only the latest words wait behind it.
 */
import { useEffect, useRef, useState } from 'react'
import { useSearch } from './searchStore.js'
import { startFiles, startTexts, type StartFile, type StartText } from './start-input.js'

export const START_NAMES_DELAY_MS = 120
export const START_TEXTS_DELAY_MS = 300
const NAMES_RETRIES = 3
/** More than is shown, since folders and repeated files are dropped. */
const FETCH_LIMIT = 24

export interface StartLookups {
  readonly files: readonly StartFile[]
  readonly texts: readonly StartText[]
  /** The words `files` answers. While it differs from the current words the rows are the previous ones, kept so the list does not flicker. */
  readonly answered: string | null
  /** The file-name lookup of `answered` failed: "no files" is not known. */
  readonly failed: boolean
}

const NOTHING: StartLookups = { files: [], texts: [], answered: null, failed: false }

interface TextJob {
  readonly query: string
  readonly cwdUri: string | null
}

export function useStartLookups(query: string | null, cwdUri: string | null): StartLookups {
  const [state, setState] = useState<StartLookups>(NOTHING)
  const textJob = useRef<TextJob | null>(null)
  const textRunning = useRef(false)

  useEffect(() => {
    if (query === null) {
      setState(NOTHING)
      return
    }
    // A failed answer is dropped as soon as anything is asked again: coming back to those words before the new answer must read as
    // "not answered yet" (an Enter waits), not as "failed". A successful answer is kept.
    setState((old) => (old.failed ? { ...old, answered: null, failed: false } : old))
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const ask = (retries: number): void => {
      window.aios.fs.searchFiles(query, FETCH_LIMIT, cwdUri, null).then(
        (result) => {
          useSearch.getState().noteIndexAnswered()
          if (!live) return
          if (result.cancelled && retries > 0) timer = setTimeout(() => ask(retries - 1), START_NAMES_DELAY_MS)
          else setState((old) => ({ ...old, files: result.cancelled ? [] : startFiles(result), answered: query, failed: result.cancelled }))
        },
        (err: unknown) => {
          useSearch.getState().noteIndexError(err)
          if (live) setState((old) => ({ ...old, files: [], answered: query, failed: true }))
        }
      )
    }
    timer = setTimeout(() => ask(NAMES_RETRIES), START_NAMES_DELAY_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [query, cwdUri])

  useEffect(() => {
    if (query === null) return
    const run = (): void => {
      const job = textJob.current
      if (job === null || textRunning.current) return
      textRunning.current = true
      const settle = (texts: readonly StartText[]): void => {
        textRunning.current = false
        if (textJob.current === job) {
          textJob.current = null
          setState((old) => ({ ...old, texts }))
        } else run()
      }
      window.aios.search.query(job.query, 'files', FETCH_LIMIT, undefined, job.cwdUri).then(
        (result) => {
          useSearch.getState().noteIndexAnswered()
          settle(startTexts(result, job.query))
        },
        (err: unknown) => {
          useSearch.getState().noteIndexError(err)
          settle([])
        }
      )
    }
    const timer = setTimeout(() => {
      textJob.current = { query, cwdUri }
      run()
    }, START_TEXTS_DELAY_MS)
    return () => {
      clearTimeout(timer)
      textJob.current = null
    }
  }, [query, cwdUri])

  return query === null ? NOTHING : state
}
