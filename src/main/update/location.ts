/**
 * TODO 1397 (ARCHITECTURE 8.5): before an update is downloaded, tell whether this user can swap the installed .app at all.
 *
 * On a Mac with several users, `/Applications/Temoto.app` belongs to the user who put it there. Another user who starts it (and registered it for
 * updates, `register.ts`) cannot move it to another folder — renaming a directory to another parent needs write access to the directory itself — so
 * every update was downloaded and then refused at the swap (`update-swap-denied`, TODO 1374). Owner decision (2026-12-07): a per-user install
 * (`~/Applications/Temoto.app`) is the standard; when the install location cannot be swapped, do not download and say how to reinstall there.
 * Administrator rights are not handled, permissions are never widened.
 *
 * **This is guidance, not a safety gate.** Whatever cannot be read is "could not tell" and the update goes on as before (`unknown`): stopping a working
 * update by mistake is the larger harm (TODO 1383 stopped updates by refusing what it could not read). Only a definite answer blocks:
 * a denial errno from `access(W_OK)`, a sticky folder whose entry belongs to someone else, or two different devices.
 *
 * `judgeInstallLocation` is a pure function of the facts (tests fix it as a table: another user's ownership cannot be reproduced there).
 * `readInstallLocationFacts` gathers them with no side effect (stat and access only — no test file, no rename).
 */
import { dirname } from 'node:path'
import type { ReasonCode } from '@shared/reason.js'
import type { FsEntryFacts } from '../../common/os/fs-entry.js'

export interface InstallLocationFacts {
  /** The uid of this process (null where there is none). */
  readonly uid: number | null
  /** The folder holding `link` (followed). */
  readonly parent: FsEntryFacts
  /** `link` itself (not followed: the real .app, a symlink of the 103 form, or missing). */
  readonly link: FsEntryFacts
  /** The device of the versions folder (or of the install root while the versions folder does not exist yet). */
  readonly versionsDevice: number | null
}

export type InstallLocationVerdict =
  | { readonly kind: 'ok' }
  /** Something could not be read: go on as before (the swap reports its own failure if there is one). */
  | { readonly kind: 'unknown'; readonly step: string; readonly errno: string | null }
  | {
      readonly kind: 'blocked'
      readonly code: ReasonCode
      /** `parent` (the folder cannot be written), `bundle` (the .app cannot be moved out), `sticky`, `owner` (another non-root user's .app), `volume`. */
      readonly step: string
      readonly errno: string | null
      readonly path: 'parent' | 'link' | 'versions'
      /** Whether `link` belongs to another user (for the log: tells "installed by another user" apart). null if unknown. */
      readonly ownedByOther: boolean | null
    }

/** errno codes that mean "this user may not" (as opposed to "could not tell"). */
const DENIED = new Set(['EACCES', 'EPERM', 'EROFS'])
const STICKY_BIT = 0o1000

export function judgeInstallLocation(facts: InstallLocationFacts): InstallLocationVerdict {
  const { uid, parent, link } = facts
  const ownedByOther = uid === null || link.uid === null || link.exists !== true ? null : link.uid !== uid
  const blocked = (
    code: ReasonCode,
    step: string,
    errno: string | null,
    path: 'parent' | 'link' | 'versions'
  ): InstallLocationVerdict => ({ kind: 'blocked', code, step, errno, path, ownedByOther })
  // Every swap writes an entry of the folder holding `link` (set aside, remove the symlink, place the new version).
  if (parent.access !== null && DENIED.has(parent.access)) return blocked('update-location-unwritable', 'parent', parent.access, 'parent')
  // The real copy is set aside into the versions folder (another parent): the .app itself must be writable.
  if (link.kind === 'directory' && link.access !== null && DENIED.has(link.access)) {
    return blocked('update-location-unwritable', 'bundle', link.access, 'link')
  }
  // A sticky folder lets only the owner of an entry (or of the folder, or root) rename it; `access` does not show that.
  if (
    parent.mode !== null &&
    (parent.mode & STICKY_BIT) !== 0 &&
    link.exists === true &&
    uid !== null &&
    uid !== 0 &&
    link.uid !== null &&
    parent.uid !== null &&
    link.uid !== uid &&
    parent.uid !== uid
  ) {
    return blocked('update-location-unwritable', 'sticky', null, 'link')
  }
  // Owner decision (2026-12-08): a real .app that belongs to another user who is not root is not swapped even when it is group-writable for this
  // user — the owner would come and go and the one who installed it could no longer update it. A root-owned .app (a one-person machine, group
  // writable for the administrator) and an unreadable owner (uid null) stay open: when in doubt, the old behaviour.
  if (uid !== null && uid !== 0 && link.kind === 'directory' && link.exists === true && link.uid !== null && link.uid !== 0 && link.uid !== uid) {
    return blocked('update-location-unwritable', 'owner', null, 'link')
  }
  if (parent.dev !== null && facts.versionsDevice !== null && parent.dev !== facts.versionsDevice) {
    return blocked('update-swap-cross-volume', 'volume', 'EXDEV', 'versions')
  }
  if (parent.access !== null || parent.exists !== true) return { kind: 'unknown', step: 'parent', errno: parent.access }
  if (link.kind === 'directory' && link.access !== null) return { kind: 'unknown', step: 'bundle', errno: link.access }
  if (link.exists === null) return { kind: 'unknown', step: 'link', errno: null }
  return { kind: 'ok' }
}

export interface InstallLocationProbe {
  entry(path: string, follow: boolean): FsEntryFacts
  uid(): number | null
}

/** Gather the facts for `link` (no side effect). The versions folder may not exist yet: then the install root's device stands in. */
export function readInstallLocationFacts(
  link: string,
  versionsDir: string,
  probe: InstallLocationProbe
): InstallLocationFacts {
  const versions = probe.entry(versionsDir, true)
  return {
    uid: probe.uid(),
    parent: probe.entry(dirname(link), true),
    link: probe.entry(link, false),
    versionsDevice: versions.dev ?? probe.entry(dirname(versionsDir), true).dev
  }
}
