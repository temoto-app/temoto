/**
 * The two files by which a repository says where its data is: a `.git` *file* (`gitdir: <path>`) and `commondir`. **The one reading of them** (TODO 1475
 * review): the check that runs before git (`capability/git-places.ts`) and `runGit`'s look at the config files (`run.ts`) both use it, so that neither
 * follows a path the other did not see. It reads them the way git does (nothing is trimmed but the line ends; the path is taken from the containing
 * folder). What git would cut or guess at (a NUL, a line end inside, bytes that are not UTF-8) is `unclear`: the check refuses it, `runGit` looks no further.
 */
import { isAbsolute } from 'node:path'

/** git takes up to 1 MB; a path is at most 1024 bytes. */
export const MAX_POINTER_BYTES = 4096

export type GitPointer =
  /** Absolute, not normalized: a `..` after a link is taken from where the link leads. */
  | { readonly kind: 'path'; readonly path: string }
  /** Not a pointer at all: git stops with an error and follows nothing. */
  | { readonly kind: 'none' }
  | { readonly kind: 'unclear' }

const PREFIX = 'gitdir: '

function decode(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}

function pointer(text: string, from: string): GitPointer {
  const path = text.replace(/[\r\n]+$/, '')
  if (path === '' || /[\0\r\n]/.test(path)) return { kind: 'unclear' }
  return { kind: 'path', path: isAbsolute(path) ? path : `${from}/${path}` }
}

/** The content of a `.git` file that lies in `folder`. */
export function readGitFile(bytes: Uint8Array, folder: string): GitPointer {
  const text = decode(bytes)
  if (text === null) return { kind: 'unclear' }
  return text.startsWith(PREFIX) ? pointer(text.slice(PREFIX.length), folder) : { kind: 'none' }
}

/** The content of the `commondir` file of `gitDir`. */
export function readCommonDir(bytes: Uint8Array, gitDir: string): GitPointer {
  const text = decode(bytes)
  return text === null ? { kind: 'unclear' } : pointer(text, gitDir)
}
