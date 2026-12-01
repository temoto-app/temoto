/**
 * TODO 745/761: checks the judgment in `scripts/check.mjs` that reruns only the failed files to separate flaky from real failures
 * (`classifyRetry`) directly, without spawn or file I/O.
 *
 * Fix of 761: it did not look at the rerun's exit code, and treated a file missing from the JSON as flaky
 * (if the rerun crashed, a real failure would pass). If the rerun's exit code is non-zero, only files marked "passed" explicitly in the JSON are
 * flaky; everything else (not listed, or failed) is treated as a failure.
 */
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- check.mjs is .mjs and has no types (the same setup as the settings-owner test)
import { classifyRetry, classifyUnhandledOnly, nextAfterFirstRun, spawnTee } from '../scripts/check.mjs'

// TODO 1365 item 16. The stderr shape is what vitest 3 printed for an unhandled error (measured with a throwaway test file).
const unhandledText = (count: number, message: string): string =>
  [
    '\u001b[31m⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯\u001b[39m',
    '',
    `\u001b[31m\u001b[1mVitest caught ${count} unhandled error${count > 1 ? 's' : ''} during the test run.`,
    'This might cause false positive tests. Resolve unhandled errors to make sure your tests are not affected.\u001b[22m\u001b[39m',
    ...Array.from({ length: count }, () =>
      ['', '\u001b[31m⎯⎯⎯⎯⎯ Uncaught Exception ⎯⎯⎯⎯⎯\u001b[39m', message, ' ❯ Timeout._onTimeout a.test.ts:4:11', ''].join('\n')
    )
  ].join('\n')
const passedReport = { numFailedTests: 0, testResults: [{ name: 'a.test.ts', status: 'passed' }] }

describe('classifyUnhandledOnly (TODO 1365 item 16)', () => {
  const timeout = 'Error: Timeout calling "onTaskUpdate"'

  it('retries when every test passed and the only unhandled error is the onTaskUpdate timeout', () => {
    expect(classifyUnhandledOnly(passedReport, unhandledText(1, timeout))).toEqual({ retry: true, count: 1 })
    expect(classifyUnhandledOnly(passedReport, unhandledText(2, `Error: [vitest-worker]: Timeout calling "onTaskUpdate" with "[]"`))).toEqual({
      retry: true,
      count: 2
    })
  })

  it('does not retry when a test file failed, or the JSON report is missing', () => {
    const failed = { numFailedTests: 1, testResults: [{ name: 'a.test.ts', status: 'failed' }] }
    expect(classifyUnhandledOnly(failed, unhandledText(1, timeout)).retry).toBe(false)
    expect(classifyUnhandledOnly({ numFailedTests: 1, testResults: [] }, unhandledText(1, timeout)).retry).toBe(false)
    expect(classifyUnhandledOnly(null, unhandledText(1, timeout)).retry).toBe(false)
  })

  it('does not retry for any other unhandled error, nor when one error is not the timeout', () => {
    expect(classifyUnhandledOnly(passedReport, unhandledText(1, 'TypeError: x is not a function')).retry).toBe(false)
    expect(classifyUnhandledOnly(passedReport, unhandledText(1, 'Error: Timeout calling "onCollected"')).retry).toBe(false)
    const mixed = `${unhandledText(1, timeout)}\nError: boom`.replace('caught 1 unhandled error', 'caught 2 unhandled errors')
    expect(classifyUnhandledOnly(passedReport, mixed).retry).toBe(false)
  })

  it('does not retry when the text has no unhandled-error summary (a plain non-zero exit stays a failure)', () => {
    expect(classifyUnhandledOnly(passedReport, '').retry).toBe(false)
    expect(classifyUnhandledOnly(passedReport, `${timeout}\n`).retry).toBe(false)
  })
})

describe('classifyRetry (TODO 761, fix for 745)', () => {
  it('when the rerun passes (exit 0) and the JSON is all passed, everything is flaky and ok', () => {
    const report = { testResults: [{ name: 'a.test.ts', status: 'passed' }, { name: 'b.test.ts', status: 'passed' }] }
    const result = classifyRetry(['a.test.ts', 'b.test.ts'], report, 0)
    expect(result).toEqual({ ok: true, flaky: ['a.test.ts', 'b.test.ts'], stillFailed: [], reportMissing: false })
  })

  it('when the rerun (exit 0) leaves some failed, that is a real failure', () => {
    const report = {
      testResults: [
        { name: 'a.test.ts', status: 'passed' },
        { name: 'b.test.ts', status: 'failed' }
      ]
    }
    const result = classifyRetry(['a.test.ts', 'b.test.ts'], report, 0)
    expect(result.ok).toBe(false)
    expect(result.flaky).toEqual(['a.test.ts'])
    expect(result.stillFailed).toEqual(['b.test.ts'])
  })

  it('TODO 761: when the rerun exits non-zero and the JSON lists only some files, the unlisted ones are not flaky (real failure)', () => {
    // Pretends the rerun crashed after writing only the a.test.ts result.
    const report = { testResults: [{ name: 'a.test.ts', status: 'passed' }] }
    const result = classifyRetry(['a.test.ts', 'b.test.ts', 'c.test.ts'], report, 1)
    expect(result.flaky).toEqual(['a.test.ts'])
    // b.test.ts / c.test.ts are not in the JSON (not explicitly marked passed), so they remain as real failures.
    expect(result.stillFailed).toEqual(['b.test.ts', 'c.test.ts'])
    expect(result.ok).toBe(false)
  })

  it('even when the rerun exits non-zero, it is flaky if all passed is explicit (fails on the safe side at the caller)', () => {
    const report = { testResults: [{ name: 'a.test.ts', status: 'passed' }] }
    const result = classifyRetry(['a.test.ts'], report, 1)
    expect(result.flaky).toEqual(['a.test.ts'])
    expect(result.stillFailed).toEqual([])
    // Even without stillFailed, it is not ok if the exit code is non-zero. The caller (runTests) fails safe: when the JSON says all passed
    // but the exit code is non-zero, it counts as a failure.
    expect(result.ok).toBe(false)
  })

  it('when the JSON report cannot be read, reportMissing and every file from before the rerun counts as failed', () => {
    const result = classifyRetry(['a.test.ts', 'b.test.ts'], null, 1)
    expect(result.reportMissing).toBe(true)
    expect(result.ok).toBe(false)
    expect(result.flaky).toEqual([])
    expect(result.stillFailed).toEqual(['a.test.ts', 'b.test.ts'])
  })
})

// TODO 1365 review: the first run's stderr is forwarded live (not held until the end), and the rerun after an unhandled-only run goes
// through the same path as the first run.
describe('spawnTee', () => {
  it('forwards stderr chunk by chunk while the child is still running, and returns the same text', async () => {
    const writes: Array<{ text: string; at: number }> = []
    const sink = { write: (chunk: string) => void writes.push({ text: chunk, at: Date.now() }) }
    const script = "process.stderr.write('first\\n'); setTimeout(() => { process.stderr.write('second\\n'); process.exit(3) }, 300)"
    const started = Date.now()
    const result = await spawnTee(process.execPath, ['-e', script], { stdio: ['ignore', 'ignore', 'pipe'] }, sink)
    expect(result.status).toBe(3)
    expect(result.stderr).toBe('first\nsecond\n')
    expect(writes.map((w) => w.text).join('')).toBe('first\nsecond\n')
    // The first chunk reached the sink long before the child exited.
    expect(writes[0]!.at - started).toBeLessThan(250)
    expect(writes.length).toBeGreaterThanOrEqual(2)
  })
})

describe('nextAfterFirstRun (TODO 1365 review)', () => {
  const report = (failed: string[]) => ({
    numFailedTests: failed.length,
    testResults: [{ name: 'ok.test.ts', status: 'passed' }, ...failed.map((name) => ({ name, status: 'failed' }))]
  })
  const timeoutText = unhandledText(1, 'Error: Timeout calling "onTaskUpdate"')

  it('failed files are rerun on their own, on either attempt (flaky vs real failure is classified as usual)', () => {
    expect(nextAfterFirstRun({ report: report(['a.test.ts']), stderr: '', attempt: 1 }).action).toBe('rerun-failed')
    expect(nextAfterFirstRun({ report: report(['a.test.ts']), stderr: timeoutText, attempt: 2 }).action).toBe('rerun-failed')
  })

  it('an unhandled-only run is rerun as a whole once; on the second attempt it fails', () => {
    expect(nextAfterFirstRun({ report: report([]), stderr: timeoutText, attempt: 1 })).toEqual({ action: 'rerun-all', count: 1 })
    expect(nextAfterFirstRun({ report: report([]), stderr: timeoutText, attempt: 2 }).action).toBe('fail')
  })

  it('anything else is a failure: no report, or a non-zero exit with nothing to classify', () => {
    expect(nextAfterFirstRun({ report: null, stderr: '', attempt: 1 }).action).toBe('fail')
    expect(nextAfterFirstRun({ report: report([]), stderr: '', attempt: 1 }).action).toBe('fail')
  })
})
