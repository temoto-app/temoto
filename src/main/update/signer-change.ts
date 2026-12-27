/**
 * TODO 1090: whether an update changes the signer (= whether a keychain prompt appears on the first launch after the restart).
 *
 * The ACL of a keychain item is per signer (designated requirement). If the signer changes, it is treated as a different app and macOS shows a prompt
 * (`docs/notes/app-shell.md`, "Keychain and launch pitfalls"). This check is used only to decide whether to show an explanation — it does not stop the update.
 *
 * The pure comparison (`keychainPromptExpected`) is separated from the read that calls `codesign` (`readBundleSigner`).
 * Ad-hoc and other signers fall to the "show" side. "Could not be read" is its own answer (null, TODO 1416): it may be a passing failure, so the caller asks again.
 */
import { OS_TOOLS } from '../../common/os/tools.js'
import type { CommandRunner } from './release-source.js'
import { reasonError } from '@shared/reason.js'
import { signerOf, signerPolicyFor, type BundleSigner, type SignerPolicy } from './stage.js'

/** Whether it is the same signer. Developer ID is compared by Team ID, self-signed by certificate name. Ad-hoc and "other" cannot be called the same (different on every build). */
export function sameSigner(a: BundleSigner, b: BundleSigner): boolean {
  if (a.kind === 'developer-id' && b.kind === 'developer-id') return a.teamId === b.teamId
  if (a.kind === 'self-signed' && b.kind === 'self-signed') return a.name === b.name
  return false
}

/** Whether updating from the running version `current` to `next` may bring up a prompt. Null if either is unreadable (null). */
export function keychainPromptExpected(current: BundleSigner | null, next: BundleSigner | null): boolean | null {
  if (current === null || next === null) return null
  return !sameSigner(current, next)
}

/** The signer of `bundle`. Null if `codesign` fails, times out, or the command is missing. */
export async function readBundleSigner(bundle: string, run: CommandRunner): Promise<BundleSigner | null> {
  try {
    const detail = await run(OS_TOOLS.codesign, ['-dv', '--verbose=2', bundle], { timeoutMs: 15_000 })
    if (detail.code !== 0) return null
    return signerOf(`${detail.stdout}\n${detail.stderr}`)
  } catch {
    return null
  }
}

/**
 * TODO 1416: the signer of the running copy, read from its path. In the real-copy form that path is the install location, so a reinstall by hand while the app
 * runs puts another build there: if the .app no longer has the running version after the read, the answer is not about this process and is null.
 */
export async function readRunningSigner(
  bundle: string,
  runningVersion: string,
  versionAt: (bundle: string) => string | null,
  run: CommandRunner
): Promise<BundleSigner | null> {
  const signer = await readBundleSigner(bundle, run)
  const found = versionAt(bundle)
  return found !== null && found !== runningVersion ? null : signer
}

/**
 * TODO 1383 review: the running build's signer cannot change while it runs, so remember the first successful (non-null) read and reuse it.
 * Until one succeeds every call reads again; a failed read is never remembered.
 */
export function rememberRunningSigner(read: () => Promise<BundleSigner | null>): () => Promise<BundleSigner | null> {
  let known: BundleSigner | null = null
  return async () => {
    if (known !== null) return known
    const signer = await read()
    if (signer !== null) known = signer
    return signer
  }
}

/**
 * TODO 1383 review: run `job` with the signer policy of the running build. An unreadable running signer is not "an untrusted update": the round is
 * skipped with its own reason before anything is fetched, extracted or removed, and the next round tries again.
 */
export async function withRunningSignerPolicy<T>(
  running: () => Promise<BundleSigner | null>,
  job: (policy: SignerPolicy) => Promise<T>
): Promise<T> {
  const signer = await running()
  if (signer === null) throw reasonError('update-running-signer-unreadable')
  return job(signerPolicyFor(signer))
}

/**
 * Compare the signer of the running build (`rememberRunningSigner`) with the .app that will run next. Not with what the install location holds: that may already
 * be the next version (TODO 1416). Null if either cannot be read.
 */
export async function detectKeychainPrompt(
  running: () => Promise<BundleSigner | null>,
  nextBundle: string,
  run: CommandRunner
): Promise<boolean | null> {
  const [current, next] = await Promise.all([running(), readBundleSigner(nextBundle, run)])
  return keychainPromptExpected(current, next)
}
