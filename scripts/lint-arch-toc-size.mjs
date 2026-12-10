// TODO 1407 item 11: the size check of the ARCHITECTURE table of contents, run only at the close of a wave (`npm run lint:toc`).
// A line (`— 13 KB`) fails when it differs from the real file by more than 1 KiB AND by more than a quarter of the real size
// (the same thresholds the test used in TODO 1404). `--fix` rewrites the drifted lines to the real size
// (temp file + rename, so a reader never sees a half-written file; the trailing newline is kept).
import { readFileSync, readdirSync, statSync, writeFileSync, renameSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const indexPath = join(root, 'docs/ARCHITECTURE.md')
const dir = join(root, 'docs/architecture')
const fix = process.argv.includes('--fix')

const sizeOf = (bytes) => (bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KB`)
const bytesOf = (listed) => (listed.endsWith('KB') ? parseInt(listed, 10) * 1024 : parseInt(listed, 10))

const present = new Set(readdirSync(dir))
const text = readFileSync(indexPath, 'utf8')
const stale = []
const out = text.replace(/(\]\(architecture\/([^)]+)\) — )(\d+ K?B)/g, (all, head, file, listed) => {
  if (!present.has(file)) return all // a missing file is the test's concern
  const real = statSync(join(dir, file)).size
  const diff = Math.abs(bytesOf(listed) - real)
  if (diff > 1024 && diff > real / 4) {
    stale.push({ file, listed, real: sizeOf(real) })
    return head + sizeOf(real)
  }
  return all
})

if (stale.length === 0) {
  console.log('lint:toc: ARCHITECTURE table of contents sizes OK')
} else if (fix) {
  const tmp = `${indexPath}.tmp-${process.pid}`
  writeFileSync(tmp, out)
  renameSync(tmp, indexPath)
  console.log(`lint:toc: rewrote ${stale.length} line(s)`)
  for (const s of stale) console.log(`  ${s.file}: ${s.listed} -> ${s.real}`)
} else {
  console.error(`lint:toc: ${stale.length} line(s) in docs/ARCHITECTURE.md differ from the real size (run \`npm run lint:toc -- --fix\`)`)
  for (const s of stale) console.error(`  ${s.file}: listed ${s.listed}, real ${s.real}`)
  process.exit(1)
}
