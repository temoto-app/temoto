#!/usr/bin/env node
// Makes the Temoto.app for distribution (the version that runs on its own; renamed from aios.app in TODO 1254), and gathers the assets to attach
// to the Release into dist/ (TODO 492, wave 24 bundle B).
//
//   npm run release                 npm run clean → npm run build → electron-builder → checks → assets and SHA256SUMS in dist/
//   node scripts/release.mjs --skip-build   uses out/ as it is (only when the out/.release-head written by the previous release.mjs run without
//                                           --skip-build is the same as HEAD. It cannot be used after npm run check)
//   node scripts/release.mjs --allow-dirty  makes it even with uncommitted changes (the version's mark becomes dirty; do not distribute)
//
// **It does not publish.** At the end it prints a `gh release create …` command, which the owner types by hand (owner decision 2 of TODO 492).
// The configuration is in scripts/release-config.mjs; the signing is in scripts/app-shell.mjs (the same as the shell).
//   node scripts/release.mjs --allow-dev-signing  lets the build be signed with `aios dev` / ad-hoc on purpose (without it, anything but
//                                           Developer ID stops the release; TODO 1365 item 14)
//   node scripts/release.mjs --dry-run      decides and prints the signing name, Hardened Runtime and notarization, and runs the checks that
//                                           write nothing (working tree; with --skip-build also out/ and its HEAD). It does not build, sign,
//                                           contact Apple or publish. A wave in progress and the nightly result are only reported
//
// Environment variables (Developer ID, Hardened Runtime and notarization were added in TODO 951. The procedure is in docs/notes/app-shell.md):
//   AIOS_SIGN_IDENTITY     the signing name or SHA-1. By default, from the keychain: "Developer ID Application: …".
//                          If that is not what would sign (an expired certificate is not listed), the release stops unless --allow-dev-signing
//                          is given; with it the fall-back is "aios dev" → ad-hoc + a warning
//   AIOS_NOTARY_PROFILE    the profile name of `xcrun notarytool store-credentials` (default aios). Used only when there is no credentials file
//   AIOS_NOTARY_CREDENTIALS  the notarization credentials file (default ~/.config/aios/notary.json, chmod 600). When it exists, it is used
//                          instead of the profile: the profile is in the data protection keychain, which cannot be read while the screen is locked
//   AIOS_NOTARIZE=0        skip notarization even with Developer ID (to try only the signing)
//   AIOS_HARDENED_RUNTIME=1  add Hardened Runtime + entitlements even without Developer ID (to try the entitlements locally)
// Without a Developer ID (only with --allow-dev-signing), it is as before (no Hardened Runtime, no notarization), and the reason for skipping is printed.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { IGNORE_NIGHTLY_ENV, NIGHTLY_RESULT, nightlyVerdict } from './smoke/nightly-lib.mjs'
import { WAVE_FILE, DURING_WAVE_ENV, ROUTINE_COMMIT_GREPS, waveInProgress } from './release-wave-guard.mjs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clean } from './clean.mjs'
import { signReleaseSums } from './plugin-signing.mjs'
import { RELEASE_BUNDLE_ID, ENTITLEMENTS, flipAppFuses, fuseProblems, readAppFuses, readCodesigningIdentities, resolveSignIdentity, signApp } from './app-shell.mjs'
import {
  ELECTRON_HELPER_PREFIX,
  INSTALL_SCRIPT,
  developerIdRequirement,
  describeNotaryAuth,
  checkSigningCertificate,
  NOTARY_CREDENTIALS_DEFAULT,
  parseNotaryCredentials,
  ghReleaseCommand,
  writeReleaseNotes,
  notarizeCommands,
  parseCodesignDetail,
  parseNotarySubmit,
  parseSpctl,
  PLUGIN_VERSIONS_ASSET,
  RELEASE_REPO,
  collectPluginFiles,
  dmgCommands,
  dmgInspectCommands,
  dmgName,
  pluginAssetName,
  pluginBundleZip,
  pluginVersionTable,
  pluginVersionTableText,
  releaseSigningMode,
  teamIdProblem,
  developerIdRequiredProblem,
  releaseAssets,
  releaseConfig,
  restoreElectronHelpers,
  sha256SumsText,
  zipName,
  APP_BUNDLE,
} from './release-config.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = pkg.version
const args = new Set(process.argv.slice(2))
for (const arg of args) {
  if (!['--skip-build', '--allow-dirty', '--dry-run', '--allow-dev-signing'].includes(arg)) {
    console.error(`release: unknown option: ${arg}`)
    process.exit(2)
  }
}

const say = (line) => console.log(`release: ${line}`)
const die = (line) => {
  console.error(`release: ${line}`)
  process.exit(1)
}
const run = (cmd, argv, options = {}) => execFileSync(cmd, argv, { cwd: root, encoding: 'utf8', ...options })

if (process.platform !== 'darwin') die('macOS only.')
if (process.arch !== 'arm64') die('Build on an Apple Silicon (arm64) Mac (only arm64 is distributed).')

// --- 0. Signing name and stage (TODO 951) ----------------------------------------------------------
// The keychain is only read, with `security find-identity` (nothing is written and no dialog is shown). Even when AIOS_SIGN_IDENTITY is given,
// it is checked against the list to decide whether it is a Developer ID.
const sign = resolveSignIdentity({
  env: process.env.AIOS_SIGN_IDENTITY,
  findIdentityOutput: readCodesigningIdentities(),
  preferDeveloperId: true,
})
// Stop before signing (also with --dry-run). Without a Team ID, the check after signing and notarization fails with a message that makes no sense (review 58-5).
const teamProblem = teamIdProblem(sign)
if (teamProblem !== null) die(teamProblem)
const mode = releaseSigningMode({ sign, env: process.env })
if (sign.warning) console.warn(`release: warning: ${sign.warning}`)
say(`Signing identity: ${sign.label}${sign.developerId ? ` (Developer ID, Team ID ${sign.teamId ?? '?'})` : ''}`)
// TODO 1201: expiry of the Developer ID certificate that will sign (a read of the certificates only; the warning also shows with --dry-run).
// A certificate that cannot be read or is not a Developer ID is a one-line note and does not stop the release; an expired one stops it.
const certCheck = checkSigningCertificate({
  sign,
  today: new Date(),
  readCertificates: () => {
    try {
      return execFileSync('security', ['find-certificate', '-a', '-Z', '-p', '-c', 'Developer ID Application'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      return null
    }
  },
})
if (certCheck.level === 'expired') die(certCheck.message)
else if (certCheck.level === 'warn') console.warn(`release: warning: ${certCheck.message}`)
else say(certCheck.message)
// TODO 1365 item 14: a distributed build must be signed with Developer ID. An expired certificate is not listed by `find-identity -v`, so the
// fall-back to `aios dev` / ad-hoc would otherwise go through with only a warning. Also stops with --dry-run (same place as the expiry stop above).
const devSigning = developerIdRequiredProblem({ sign, allowDevSigning: args.has('--allow-dev-signing') })
if (devSigning !== null) die(devSigning)
say(`Hardened Runtime: ${mode.hardened ? `on (${ENTITLEMENTS.app} / ${ENTITLEMENTS.helper})` : 'off'}`)
// The credentials file wins over the keychain profile (the profile cannot be read while the screen is locked, so an unattended run fails with 69).
const credentialsEnv = (process.env.AIOS_NOTARY_CREDENTIALS ?? '').trim()
const credentialsPath = credentialsEnv || join(homedir(), NOTARY_CREDENTIALS_DEFAULT)
/** @type {import('./release-config.mjs').NotaryAuth} */
let notaryAuth = { kind: 'profile', profile: mode.profile }
if (mode.notarize) {
  if (existsSync(credentialsPath)) {
    const parsed = parseNotaryCredentials(readFileSync(credentialsPath, 'utf8'), statSync(credentialsPath).mode)
    if (!parsed.ok) die(`the notarization credentials file is unusable: ${credentialsPath}: ${parsed.reason}`)
    notaryAuth = parsed.auth
  } else if (credentialsEnv !== '') {
    die(`the AIOS_NOTARY_CREDENTIALS file does not exist: ${credentialsPath}`)
  }
}
say(`Notarization: ${mode.notarize ? `yes (${describeNotaryAuth(notaryAuth)})` : 'no'}`)
for (const line of mode.skipped) say(line)
if (sign.adhoc) console.warn('release: warning: auto-update (src/main/update/stage.ts) rejects an ad-hoc build (it accepts Developer ID and aios dev)')
const hardened = mode.hardened
  ? { app: join(root, ENTITLEMENTS.app), helper: join(root, ENTITLEMENTS.helper), timestamp: mode.timestamp }
  : null
for (const file of hardened ? [hardened.app, hardened.helper] : []) if (!existsSync(file)) die(`entitlements file not found: ${file}`)
const dryRun = args.has('--dry-run')
const stopDryRun = () => {
  say('--dry-run: stopping here (no build, signing or notarization)')
  process.exit(0)
}
// A dry run is never stopped by the wave guard or the nightly result (TODO 1387): it only says what a release would do.
const holdBack = (message) => (dryRun ? say(`--dry-run: a release would stop here: ${message}`) : die(message))
// --- 0.5. A wave in progress (TODO 1387): the scheduled release must not publish a half-finished main ---------------
// (Under --dry-run it only reports.) "Last change" is the newest of: the file's own last change (its last
// commit, or the mtime when it is uncommitted / untracked) and the last commit on this branch that the release routine did not make
// itself. A wave that runs past 24 hours keeps merging into main without touching the file, so the file's age alone would call a
// running wave "left behind" (review of wave 116). The routine's own commits (`release: v…`, its tidy-up of notes) are left out, or
// a file that really was left behind would never age.
{
  const waveFile = join(root, WAVE_FILE)
  let lastChangeMs = null
  if (existsSync(waveFile)) {
    const tracked = run('git', ['log', '-1', '--format=%ct', '--', WAVE_FILE]).trim()
    const uncommitted = run('git', ['status', '--porcelain', '--', WAVE_FILE]).trim() !== ''
    const fileMs = tracked !== '' && !uncommitted ? Number(tracked) * 1000 : statSync(waveFile).mtimeMs
    const work = run('git', ['log', '-1', '--format=%ct', '--invert-grep', ...ROUTINE_COMMIT_GREPS.flatMap((p) => ['--grep', p])]).trim()
    lastChangeMs = Math.max(fileMs, work === '' ? 0 : Number(work) * 1000)
  }
  const wave = waveInProgress({ lastChangeMs, nowMs: Date.now(), override: process.env[DURING_WAVE_ENV] === '1' })
  if (wave.block) holdBack(wave.message)
  else if (wave.message !== '') say(`warning: ${wave.message}`)
}
// --- 0.6. The last nightly smoke:full (`npm run smoke:nightly`): waves no longer run all of it, so a failure there must stop the release.
{
  const file = join(root, NIGHTLY_RESULT)
  const result = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  const nightly = nightlyVerdict({ result, nowMs: Date.now(), override: process.env[IGNORE_NIGHTLY_ENV] === '1' })
  if (nightly.block) holdBack(nightly.message)
  else if (nightly.message !== '') say(`warning: ${nightly.message}`)
}
if (mode.notarize && !dryRun) {
  // Before the heavy build, check that the profile exists and that it reaches Apple (if not, show how to make it, and stop).
  const [cmd, argv] = notarizeCommands({ app: '', zip: '', profile: mode.profile, auth: notaryAuth }).preflight
  const probe = spawnSync(cmd, argv, { encoding: 'utf8' })
  if (probe.status !== 0) {
    die(
      notaryAuth.kind === 'profile'
        ? `notarytool profile "${mode.profile}" is unusable (exit code ${probe.status}). The keychain cannot be read while the screen is locked or the Mac is asleep.` +
            `To run unattended, put the credentials in ${credentialsPath} (chmod 600). To create the profile, run xcrun notarytool store-credentials ${mode.profile} ` +
            '(see "What the owner does by hand" in docs/notes/app-shell.md). To build without notarizing, set AIOS_NOTARIZE=0'
        : `cannot reach Apple with the notarization credentials (exit code ${probe.status}). Check the contents of ${credentialsPath} (app-specific password / API key)`,
    )
  }
  say(`Notarization credentials are usable: ${describeNotaryAuth(notaryAuth)}`)
}

// --- 1. Working tree ---------------------------------------------------------------------------
const commit = run('git', ['rev-parse', 'HEAD']).trim()
const dirty = run('git', ['status', '--porcelain', '--untracked-files=no']).trim() !== ''
if (dirty && !args.has('--allow-dirty')) {
  die('There are uncommitted changes. Commit before building (the __AIOS_BUILD__ version stamp would be dirty; use --allow-dirty just to try it)')
}
say(`version ${version} / commit ${commit.slice(0, 12)}${dirty ? ' (dirty)' : ''}`)

// A build empties out/ and dist/, so a dry run that would build stops here. With --skip-build it goes on to check the existing out/.
if (dryRun && !args.has('--skip-build')) stopDryRun()

// --- 2. Build ---------------------------------------------------------------------------
if (args.has('--skip-build')) {
  say('skipping npm run build (--skip-build)')
} else {
  // TODO 1203: build from an empty state (no old plugins or helpers from out/ remain. out/check/ remains).
  const removed = clean(root)
  say(`emptied out/ and dist/ (${removed.length} item(s); out/check/ is kept)`)
  say('npm run build')
  // TODO 1190: the mark of the distributed version does not embed the commit of the build source (with AIOS_RELEASE=1 the commit is unknown, and the date is the build time)
  execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit', env: { ...process.env, AIOS_RELEASE: '1' } })
  // Keep "which HEAD it was made from" outside the bundle (not put into the bundle; it is also excluded from the zip with !out/.release-head).
  writeFileSync(join(root, 'out', '.release-head'), `${commit}\n`)
}
const mainBundle = join(root, 'out', 'main', 'index.js')
if (!existsSync(mainBundle)) die(`build output not found: ${mainBundle}`)
for (const helper of [
  'speech-helper/speech-helper',
  'pdf-helper/pdf-helper',
  'vision-helper/vision-helper',
  'input-source-helper/input-source-helper',
  'network-cost-helper/network-cost-helper'
]) {
  // If swiftc is missing, the helpers are not made, with a warning (build:speech / build:input-source). The distributed version must not lack them.
  if (!existsSync(join(root, 'out', helper))) die(`helper not found: out/${helper} (swiftc from the Command Line Tools is required)`)
}
if (!existsSync(join(root, 'out', 'plugins'))) die('out/plugins not found (npm run build:plugins)')

// --skip-build accepts only a previous release build made from the current HEAD (so that the out/ of an old commit is not packed; review Y-4).
if (args.has('--skip-build')) {
  const headFile = join(root, 'out', '.release-head')
  const built = existsSync(headFile) ? readFileSync(headFile, 'utf8').trim() : ''
  if (built !== commit) {
    die(`out/ is not a release build made from the current HEAD (out/.release-head: ${built.slice(0, 12) || 'none'} / HEAD: ${commit.slice(0, 12)}). Rebuild without --skip-build`)
  }
}

// Is the version mark (TODO 316 / 1190) that of a distributed version? It does not embed the commit of the build source (the commit is unknown).
// It stops --skip-build from packing the out/ of a development build (which has a commit).
const stampedCommits = new Set()
for (const name of ['index.js', ...readdirSync(join(root, 'out', 'main', 'chunks')).map((n) => `chunks/${n}`)]) {
  const text = readFileSync(join(root, 'out', 'main', name), 'utf8')
  for (const m of text.matchAll(/"?commit"?:\s*"([0-9a-f]{40,64}|unknown)"/g)) stampedCommits.add(m[1])
}
if (stampedCommits.size !== 1 || !stampedCommits.has('unknown')) {
  die(`the version stamp in out/main is not in the distributed form (commit: ${[...stampedCommits].map((c) => c.slice(0, 12)).join(', ') || 'none'}). Rebuild with AIOS_RELEASE=1 npm run build (so the source commit is not put in the stamp)`)
}

if (dryRun) stopDryRun()

// --- 3. electron-builder -----------------------------------------------------------------
const dist = join(root, 'dist')
rmSync(dist, { recursive: true, force: true })


/** Right after electron-builder assembles the .app (before the zip), signs it in the same order as the shell. */
async function afterPack(context) {
  const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  // Copying from electronDist leaves Electron's default app behind (it has no effect, because Resources/app is read first, but it is removed as the shell does).
  rmSync(join(app, 'Contents', 'Resources', 'default_app.asar'), { force: true })
  // TODO 499: restores the Helpers to `Electron Helper*.app` (before signing). If they are left renamed, Electron treats the app as packaged and drops
  // NODE_OPTIONS, and plugin-host's Node permission model is silently lost.
  const restored = restoreElectronHelpers(app, context.packager.appInfo.productFilename)
  say(`restored Helper apps to their default names: ${restored.length} (${restored.map((s) => s.toApp).join(', ')})`)
  // TODO 1378: the fuses (RunAsNode / --inspect off) are flipped before signing; the signature covers Electron Framework, where the wire is.
  await flipAppFuses(app)
  say('fuses: RunAsNode and EnableNodeCliInspectArguments off (TODO 1378)')
  say(`Signing: ${app}`)
  // TODO 1254: the main binary of the distributed version has the productName's name (`Contents/MacOS/Temoto`), not the shell's default (`aios`).
  const plan = signApp(app, sign.identity, { hardened, bundleId: RELEASE_BUNDLE_ID, mainExecutable: `Contents/MacOS/${context.packager.appInfo.productFilename}` })
  say(`Signed: ${plan.length} item(s)${hardened ? ' (Hardened Runtime + entitlements)' : ''}`)
  if (mode.notarize) notarize(app)
}

/**
 * TODO 951: sends the signed .app for notarization, and staples it to the .app (a zip cannot be stapled, so this is before electron-builder makes the zip).
 * Authentication is the keychain profile or the credentials file (`notaryAuth`). The result prints only the id and status (Apple's record can be looked up with notarytool log).
 */
function notarize(app) {
  const work = mkdtempSync(join(tmpdir(), 'aios-notarize-'))
  try {
    const commands = notarizeCommands({ app, zip: join(work, 'aios-notarize.zip'), profile: mode.profile, auth: notaryAuth })
    run(...commands.zip)
    say('submitting for notarization (notarytool submit --wait; takes a few minutes)')
    const submit = spawnSync(...commands.submit, { encoding: 'utf8' })
    const result = parseNotarySubmit(submit.stdout ?? '')
    say(`Notarization: id ${result.id ?? '?'} / status ${result.status ?? '?'}`)
    if (submit.status !== 0 || result.status !== 'Accepted') {
      if (result.id !== null) {
        const log = spawnSync(...commands.log(result.id), { encoding: 'utf8' })
        console.error(log.stdout)
      }
      die(`notarization was not accepted (status ${result.status ?? '?'}, exit code ${submit.status}). See the notarytool log above`)
    }
    run(...commands.staple, { stdio: ['ignore', 'pipe', 'pipe'] })
    run(...commands.validate, { stdio: ['ignore', 'pipe', 'pipe'] })
    say('Notarization: Accepted; stapler staple / validate passed')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

const { build, Platform, Arch } = await import('electron-builder')
await build({
  projectDir: root,
  targets: Platform.MAC.createTarget(['zip', 'dmg'], Arch.arm64),
  config: releaseConfig({ version, afterPack }),
  publish: 'never',
})

const zipPath = join(dist, zipName(version))
if (!existsSync(zipPath)) die(`zip was not created: ${zipPath}`)
const dmgPath = join(dist, dmgName(version))
if (!existsSync(dmgPath)) die(`DMG was not created: ${dmgPath}`)

// --- 3.5 Signing, notarization and stapling of the DMG (TODO 1243 stage 1) ---------------------------------------------
// The .app is already notarized in afterPack. The DMG itself also gets Developer ID signing, notarization and stapling (so it passes even offline, right after download).
// Without a Developer ID, neither signing nor notarization is done (an ad-hoc DMG has no meaning; the reason is printed).
if (sign.developerId) {
  const dmg = dmgCommands({ dmg: dmgPath, identity: sign.identity, profile: mode.profile, auth: notaryAuth })
  const dmgCheck = dmgInspectCommands({ dmg: dmgPath })
  run(...dmg.sign, { stdio: ['ignore', 'pipe', 'pipe'] })
  run(...dmgCheck.verifySign, { stdio: ['ignore', 'pipe', 'pipe'] })
  say(`Signed the DMG: ${dmgName(version)}`)
  if (mode.notarize) {
    say('submitting the DMG for notarization (notarytool submit --wait; takes a few minutes)')
    const submit = spawnSync(...dmg.submit, { encoding: 'utf8' })
    const result = parseNotarySubmit(submit.stdout ?? '')
    say(`DMG notarization: id ${result.id ?? '?'} / status ${result.status ?? '?'}`)
    if (submit.status !== 0 || result.status !== 'Accepted') {
      if (result.id !== null) console.error(spawnSync(...dmg.log(result.id), { encoding: 'utf8' }).stdout)
      die(`DMG notarization was not accepted (status ${result.status ?? '?'}, exit code ${submit.status}). See the notarytool log above`)
    }
    run(...dmg.staple, { stdio: ['ignore', 'pipe', 'pipe'] })
    run(...dmgCheck.validate, { stdio: ['ignore', 'pipe', 'pipe'] })
    say('DMG notarization: Accepted; stapler staple / validate passed')
  }
} else {
  say('DMG: not signed or notarized (not a Developer ID build)')
}

// --- 4. Checks: expand with ditto as the users do, and look at the signature and the contents ----------------------------
const check = mkdtempSync(join(tmpdir(), 'aios-release-'))
/** TODO 1144 stage 1: the extension version table. Made from the manifests inside the expanded .app (= what is distributed). */
let pluginTable = null
/** TODO 1144 stage 2: the names of the zips of each extension (inside dist/, in id order). */
let pluginAssets = []
try {
  run('ditto', ['-x', '-k', zipPath, check])
  const app = join(check, APP_BUNDLE)
  if (!existsSync(app)) die(`${APP_BUNDLE} is not in the zip (${readdirSync(check).join(', ')})`)
  // --strict drops a "symlink that points outside the bundle". It did not pass for the shell (Resources/app → the repo), but the distributed version passes.
  run('codesign', ['--verify', '--deep', '--strict', app], { stdio: ['ignore', 'pipe', 'pipe'] })
  // codesign -d writes its result to stderr.
  const detail = parseCodesignDetail(spawnSync('codesign', ['-dv', '--verbose=2', app], { encoding: 'utf8' }).stderr)
  const identifier = detail.identifier
  const authority = detail.authorities[0] ?? (detail.adhoc ? 'ad-hoc' : '?')
  if (identifier !== RELEASE_BUNDLE_ID) die(`the signature identifier is not ${RELEASE_BUNDLE_ID}: ${identifier}`)
  say(`Signature: Identifier=${identifier} / Authority=${authority} / TeamIdentifier=${detail.teamId ?? 'not set'}`)
  // TODO 1378: the fuses of what users get (the wire is read from the extracted copy, after signing and notarization).
  const fuses = fuseProblems(await readAppFuses(app))
  if (fuses.length > 0) die(`the fuses of the extracted .app are not as configured: ${fuses.join('; ')}`)
  say('Verified: fuses RunAsNode off / EnableNodeCliInspectArguments off / EnableNodeOptionsEnvironmentVariable on')
  if (hardened) {
    // TODO 951: whether Hardened Runtime is on the main binary and on the Helpers (the condition of notarization).
    for (const rel of ['', 'Contents/Frameworks/Electron Helper.app', 'Contents/Frameworks/Electron Helper (Renderer).app']) {
      const d = parseCodesignDetail(spawnSync('codesign', ['-dv', '--verbose=2', join(app, rel)], { encoding: 'utf8' }).stderr)
      if (!d.runtime) die(`Hardened Runtime is not set: ${rel || APP_BUNDLE}`)
    }
    say('Verified: Hardened Runtime on the app and Helpers (flags=runtime)')
  }
  if (sign.developerId) {
    if (detail.teamId !== sign.teamId) die(`the signature Team ID is not ${sign.teamId}: ${detail.teamId}`)
    const req = spawnSync('codesign', ['--verify', '--strict', '-R', developerIdRequirement(sign.teamId ?? ''), app], { encoding: 'utf8' })
    if (req.status !== 0) die(`does not satisfy the Developer ID requirement (Team ID ${sign.teamId}): ${req.stderr.trim()}`)
    say(`Verified: satisfies the Developer ID requirement (Apple CA chain + Team ID ${sign.teamId})`)
  }
  if (mode.notarize) {
    // The same judgment as on the user's Mac (Gatekeeper). It also checks, on the copy expanded from the zip, that the staple is inside the zip.
    if (!detail.stapled) die('the notarization ticket is not stapled to the extracted .app')
    run('xcrun', ['stapler', 'validate', app], { stdio: ['ignore', 'pipe', 'pipe'] })
    const assess = parseSpctl(spawnSync('spctl', ['-a', '-vv', '-t', 'exec', app], { encoding: 'utf8' }).stderr)
    if (!assess.accepted || assess.source !== 'Notarized Developer ID') {
      die(`Gatekeeper rejects it (spctl: ${assess.accepted ? 'accepted' : 'rejected'} / source=${assess.source ?? '?'})`)
    }
    say('Verified: stapler validate passed, spctl -a is accepted / source=Notarized Developer ID')
  }
  // TODO 499: whether the Helpers keep their default names (if they are renamed, plugin-host's permission model does not take effect).
  const frameworks = readdirSync(join(app, 'Contents', 'Frameworks'))
  const renamed = frameworks.filter((name) => / Helper.*\.app$/.test(name) && !name.startsWith(`${ELECTRON_HELPER_PREFIX} Helper`))
  if (renamed.length > 0 || !frameworks.includes(`${ELECTRON_HELPER_PREFIX} Helper.app`)) {
    die(`a Helper does not have its default name (${renamed.join(', ') || 'Electron Helper.app is missing'}). The plugin-host permission model would break (TODO 499)`)
  }
  const appDir = join(app, 'Contents', 'Resources', 'app')
  if (!existsSync(appDir) || lstatSync(appDir).isSymbolicLink()) die('Contents/Resources/app is not a real directory')
  for (const rel of [
    'out/main/index.js',
    // TODO 1378: the MCP gateway relay (the CLI starts it; it replaced out/main/gateway.js run with ELECTRON_RUN_AS_NODE).
    'out/mcp-gateway/aios-mcp-gateway',
    'out/speech-helper/speech-helper',
    'out/pdf-helper/pdf-helper',
    'out/vision-helper/vision-helper',
    'out/input-source-helper/input-source-helper',
    'out/network-cost-helper/network-cost-helper',
    'compat/backend-paths.json',
    // TODO 1174: the bundled Help.
    'resources/help/index.html',
    // TODO 1269: the menu bar template image.
    'resources/tray/trayTemplate.png',
    // TODO 1302: the menu bar image shown while a conversation is running.
    'resources/tray/trayRunningTemplate.png',
    // TODO 1319: the static page for a window whose renderer kept dying.
    'resources/recovery/index.html',
    // TODO 1315: the bundled local-model provider (without it the context length silently falls back to the default) and its package list.
    'out/local-provider/ollama-provider.mjs',
    'out/local-provider/packages.json',
    // TODO 1186: the bundled change history.
    'CHANGELOG.md',
    'node_modules/better-sqlite3-multiple-ciphers/prebuilds/darwin-arm64.node',
    'node_modules/@parcel/watcher-darwin-arm64/watcher.node',
    'node_modules/kuromoji/dict/base.dat.gz',
  ]) {
    if (!existsSync(join(appDir, rel))) die(`missing from the extracted .app: Resources/app/${rel}`)
  }
  // TODO 1378: the gateway relay must execute as it is signed in the .app (Hardened Runtime, no entitlements). Without its environment it
  // refuses with exit 2 by design, so 2 proves it ran; a signature or architecture problem shows up as a signal or another code.
  const relayRun = spawnSync(join(appDir, 'out', 'mcp-gateway', 'aios-mcp-gateway'), [], { env: {}, encoding: 'utf8', timeout: 10_000 })
  if (relayRun.status !== 2) die(`the MCP gateway relay did not run from the extracted .app (exit ${relayRun.status ?? relayRun.signal}): ${relayRun.stderr ?? ''}`)
  say('Verified: extracted with ditto -x -k; codesign --verify --deep --strict passed; contents are complete; Helpers have their default names')
  const pluginsDir = join(appDir, 'out', 'plugins')
  const pluginDirs = readdirSync(pluginsDir).filter((name) => existsSync(join(pluginsDir, name, 'manifest.json')))
  const manifests = pluginDirs.map((name) => JSON.parse(readFileSync(join(pluginsDir, name, 'manifest.json'), 'utf8')))
  if (manifests.length === 0) die('no extension manifest in the extracted .app: Resources/app/out/plugins/*/manifest.json')
  // TODO 1144 stage 2: the bundle zip of each extension (the contents of the .app that is distributed). The aios "update" checks the SHA-256 and expands it.
  const assets = {}
  pluginDirs.forEach((name, index) => {
    const { id, version: pluginVersion } = manifests[index]
    if (typeof id !== 'string' || typeof pluginVersion !== 'string') die(`${name}: the manifest has no id / version`)
    const asset = pluginAssetName(id, pluginVersion)
    const bytes = pluginBundleZip(collectPluginFiles(join(pluginsDir, name)))
    writeFileSync(join(dist, asset), bytes)
    assets[id] = { asset, sha256: createHash('sha256').update(bytes).digest('hex') }
  })
  pluginTable = pluginVersionTable({ version, manifests, assets })
  pluginAssets = Object.values(pluginTable.plugins).map((entry) => entry.asset)
  say(`Extension version table: ${Object.entries(pluginTable.plugins).map(([id, e]) => `${id} ${e.version}`).join(', ')}`)
  say(`Per-extension assets: ${pluginAssets.length} (${pluginAssets.join(', ')})`)
} finally {
  rmSync(check, { recursive: true, force: true })
}

// --- 4.5 Checks: the DMG (TODO 1243 stage 1) ---------------------------------------------------------
// It is mounted read-only, and the contents (only a link to Temoto.app and /Applications) and the signature of the .app are looked at. The mount is always detached.
{
  /** @param {string} message @returns {never} */
  const fail = (message) => {
    throw new Error(message)
  }
  const dmg = dmgInspectCommands({ dmg: dmgPath })
  const mountpoint = mkdtempSync(join(tmpdir(), 'aios-dmg-'))
  let attached = false
  // `die` calls process.exit, so finally does not run. Inside try, throw instead, and call die after the detach and the deletion.
  let failure = null
  try {
    run(...dmg.attach(mountpoint), { stdio: ['ignore', 'pipe', 'pipe'] })
    attached = true
    const entries = readdirSync(mountpoint).filter((name) => !name.startsWith('.'))
    if (!entries.includes(APP_BUNDLE)) fail(`${APP_BUNDLE} is not in the DMG (${entries.join(', ')})`)
    const link = join(mountpoint, 'Applications')
    if (!existsSync(link) || !lstatSync(link).isSymbolicLink()) fail('the DMG has no link to Applications')
    const mounted = join(mountpoint, APP_BUNDLE)
    run('codesign', ['--verify', '--deep', '--strict', mounted], { stdio: ['ignore', 'pipe', 'pipe'] })
    const inside = parseCodesignDetail(spawnSync('codesign', ['-dv', '--verbose=2', mounted], { encoding: 'utf8' }).stderr)
    if (inside.identifier !== RELEASE_BUNDLE_ID) fail(`the signature identifier inside the DMG is not ${RELEASE_BUNDLE_ID}: ${inside.identifier}`)
    if (mode.notarize && !inside.stapled) fail('the notarization ticket is not stapled to the .app inside the DMG')
    say(`Verified: the DMG contains ${entries.join(', ')}; the .app signature passed`)
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  } finally {
    if (attached) spawnSync(...dmg.detach(mountpoint), { encoding: 'utf8' })
    rmSync(mountpoint, { recursive: true, force: true })
  }
  if (failure !== null) die(failure)
  if (mode.notarize) {
    run(...dmg.validate, { stdio: ['ignore', 'pipe', 'pipe'] })
    const assess = parseSpctl(spawnSync(...dmg.assess, { encoding: 'utf8' }).stderr)
    if (!assess.accepted || assess.source !== 'Notarized Developer ID') {
      die(`Gatekeeper rejects the DMG (spctl: ${assess.accepted ? 'accepted' : 'rejected'} / source=${assess.source ?? '?'})`)
    }
    say('Verified: DMG stapler validate passed, spctl -a -t open is accepted / source=Notarized Developer ID')
  }
}

// --- 5. The rest to attach, and SHA256SUMS ---------------------------------------------------------
copyFileSync(join(root, 'scripts', INSTALL_SCRIPT), join(dist, INSTALL_SCRIPT))
copyFileSync(join(root, 'compat', 'install-backend.sh'), join(dist, 'install-backend.sh'))
// TODO 1144 stage 1: the extension version table (it is also listed in SHA256SUMS; aios reads it after checking the SHA-256).
writeFileSync(join(dist, PLUGIN_VERSIONS_ASSET), pluginVersionTableText(pluginTable))
const assets = releaseAssets(version, pluginAssets).filter((name) => name !== 'SHA256SUMS')
const sums = assets.map((name) => ({
  name,
  sha256: createHash('sha256').update(readFileSync(join(dist, name))).digest('hex'),
}))
writeFileSync(join(dist, 'SHA256SUMS'), sha256SumsText(sums))
// TODO 1144 stage 4: signs with Ed25519 right after writing SHA256SUMS (the secret key is outside the repo. While the public key is empty, it warns and
// goes on even without a key; if one is embedded, it fails).
// A stale SHA256SUMS.sig left in dist/ is not used (it is removed first, so that an unsigned run does not attach it).
rmSync(join(dist, 'SHA256SUMS.sig'), { force: true })
let signed = false
try {
  const result = signReleaseSums({ distDir: dist, writeFile: writeFileSync, root })
  signed = result.signed
  if (result.warning !== null) say(`warning: ${result.warning}`)
} catch (err) {
  console.error(`release: ${err.message}`)
  process.exit(1)
}

console.log('')
say(`Done (dist/):${signed ? ' + SHA256SUMS.sig (extension signature)' : ''}`)
for (const { name, sha256 } of sums) console.log(`  ${sha256}  ${name}`)
console.log('')
// TODO 1185: the Release is made in the public repo. The tag v<version> is put on the public commit and pushed beforehand (if --verify-tag is missing, it stops).
say(`Publishing is done by hand by the owner (this script does not upload). After pushing tag v${version} to ${RELEASE_REPO}:`)
console.log('')
console.log(ghReleaseCommand({ version, commit: null, pluginAssets, signed, notesFile: writeReleaseNotes(root, version) }))
console.log('')
say(`identifier: ${RELEASE_BUNDLE_ID} / signing identity: ${sign.label} / Hardened Runtime: ${mode.hardened ? 'yes' : 'no'} / notarization: ${mode.notarize ? 'Accepted + staple' : 'no'}`)
for (const line of mode.skipped) say(line)
