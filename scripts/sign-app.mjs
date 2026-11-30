#!/usr/bin/env node
// Re-signs an existing aios.app shell without remaking it (TODO 375, wave 20 bundle J).
//
//   node scripts/sign-app.mjs [shell path]   the default is ~/Applications/aios.app
//
// The target of `Contents/Resources/app` (aios-stable and the like) is not changed. `npm run app` remakes the shell and points it at that repo,
// so when you want only to change the signature, use this instead (the sign stage of scripts/verify-selfsign.sh calls it). The way the signing
// name is chosen is the same as in make-app.mjs (AIOS_SIGN_IDENTITY → "aios dev" in the keychain → ad-hoc + a warning).
//
// It can also be used on an old-form shell (CFBundleExecutable is a shell script and the binary is `aios-bin`): `aios-bin` also gets the
// identifier local.aios (the form that showed notifications when applied by hand on 2026-10-03). But the correct form is to remake it with
// make-app.mjs. The signature of a running shell is not changed (that would rewrite a binary that is running).
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { readCodesigningIdentities, resolveSignIdentity, signApp } from './app-shell.mjs'

if (process.platform !== 'darwin') {
  console.error('This script is macOS only.')
  process.exit(1)
}

const app = resolve(process.argv[2] ?? join(homedir(), 'Applications', 'aios.app'))
const plist = join(app, 'Contents', 'Info.plist')
if (!existsSync(plist)) {
  console.error(`Shell not found: ${app}`)
  process.exit(1)
}

let executable
try {
  executable = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleExecutable', plist], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
} catch {
  console.error(`Info.plist has no CFBundleExecutable: ${plist}`)
  process.exit(1)
}

// If the executable inside the shell is running, stop. (pgrep -f takes a regular expression, so passing the `.` through as it is would only match too broadly.)
try {
  execFileSync('pgrep', ['-f', `${join(app, 'Contents', 'MacOS')}/`], { stdio: 'ignore' })
  console.error(`${app} is running. Quit it and run this again.`)
  process.exit(1)
} catch { /* pgrep returned 1: not running */ }

if (existsSync(join(app, 'Contents', 'MacOS', 'aios-bin'))) {
  console.warn('Old-style shell (aios-bin). Only the signature is fixed; rebuild it with make-app.mjs to get the current layout.')
}

const sign = resolveSignIdentity({
  env: process.env.AIOS_SIGN_IDENTITY,
  findIdentityOutput: process.env.AIOS_SIGN_IDENTITY ? null : readCodesigningIdentities(),
})
if (sign.warning) console.warn(`warning: ${sign.warning}`)
console.log(`Signing identity: ${sign.label}`)
try {
  const plan = signApp(app, sign.identity, { mainExecutable: `Contents/MacOS/${executable}` })
  console.log(`Signed: ${plan.length} item(s) (${app})`)
} catch (error) {
  const detail = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr).trim() : String(error)
  console.error(`codesign failed.\n${detail}`)
  process.exit(1)
}
