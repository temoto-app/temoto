#!/usr/bin/env node
// TODO 1378 (review): prints guidance when the dogfood shell's Electron fuses do not match the code it points at (`shellFuseAdvice`).
// Called at the end of scripts/promote-stable.sh. It only reads the shell; it never remakes it. Any failure to read prints nothing.
//
//   node scripts/check-shell-fuses.mjs <path to aios.app> <code directory the shell points at>
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readAppFuses, shellFuseAdvice } from './app-shell.mjs'

const [app, code] = process.argv.slice(2)
if (app === undefined || code === undefined || !existsSync(app)) process.exit(0)
try {
  const advice = shellFuseAdvice(await readAppFuses(app), existsSync(join(code, 'tools', 'mcp-gateway', 'aios-mcp-gateway.c')))
  if (advice !== null) console.log(advice)
} catch {
  // An old shell layout or no @electron/fuses: nothing to say.
}
