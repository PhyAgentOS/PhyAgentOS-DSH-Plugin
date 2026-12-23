import assert from 'node:assert/strict'
import { test } from 'node:test'

import { startKernel } from './support/kernel.mjs'

/** Run `code` in a new session, stop it after 200 ms by its time limit, and check that the session lives on. */
async function stopped(t, code) {
  const { kernel } = await startKernel(t)
  await kernel.run('import os, signal, time\nkept = 5')
  const result = await kernel.run(code, { timeoutMs: 200 })
  assert.equal(result.ok, false)
  assert.equal(result.interrupted, 'timeout')
  assert.equal(result.killed, undefined)
  assert.equal(result.crashed, undefined)
  const after = await kernel.run('print(kept)')
  assert.equal(after.output, '5\n')
  return result
}

test('a stop ends a busy loop, returns only what was printed and keeps the variables', async t => {
  const { kernel } = await startKernel(t)
  await kernel.run('kept = 5')
  const result = await kernel.run('print("busy")\nwhile True: pass', { signal: AbortSignal.timeout(300) })
  assert.equal(result.ok, false)
  assert.equal(result.interrupted, 'aborted')
  assert.equal(result.output, 'busy\n')
  const after = await kernel.run('print(kept)')
  assert.equal(after.output, '5\n')
})

test('a time limit stops the code even when it is reached before the code has started', async t => {
  const { kernel } = await startKernel(t)
  const result = await kernel.run('import time\nwhile True:\n  time.sleep(0.01)', { timeoutMs: 1 })
  assert.equal(result.interrupted, 'timeout')
  assert.equal(result.output, '')
  assert.ok(result.elapsedMs < 2000)
})

test('a time limit larger than a timer can hold is no limit', async t => {
  const { kernel } = await startKernel(t)
  const result = await kernel.run('import time\ntime.sleep(0.2)\nprint("finished")', { timeoutMs: 1e13 })
  assert.equal(result.ok, true)
  assert.equal(result.output, 'finished\n')
  assert.equal(result.interrupted, undefined)
})

for (const [name, code] of [
  ['a bare except in a loop', 'while True:\n  try:\n    time.sleep(0.01)\n  except:\n    pass'],
  ['except BaseException and continue', 'while True:\n  try:\n    time.sleep(0.01)\n  except BaseException:\n    continue'],
  ['a return inside except', 'def step():\n  try:\n    time.sleep(0.01)\n  except:\n    return "recovered"\nwhile True:\n  step()'],
  ['an outer except that catches what the inner one raised', `while True:
  try:
    try:
      time.sleep(0.01)
    except KeyboardInterrupt:
      raise RuntimeError("inner")
  except RuntimeError:
    pass`],
  ['a cleanup that fails inside a retry loop', `while True:
  try:
    try:
      time.sleep(0.01)
    finally:
      raise ValueError("cleanup failed")
  except ValueError:
    pass`],
  ['a with statement that suppresses it', 'import contextlib\nwith contextlib.suppress(KeyboardInterrupt):\n  time.sleep(30)'],
]) {
  test(`code that swallows the stop does not run on: ${name}`, async t => {
    const result = await stopped(t, `${code}\nprint("after")`)
    assert.equal(result.output, '')
    assert.ok(result.elapsedMs < 3000, `took ${result.elapsedMs} ms`)
  })
}

test('code may catch the stop to clean up, and nothing after the try statement runs', async t => {
  const result = await stopped(t, 'try:\n  time.sleep(30)\nexcept KeyboardInterrupt:\n  print("caught")\nprint("after")')
  assert.equal(result.output, 'caught\n')
})

test('a cleanup that takes longer than 5 seconds runs to its end, its own try statements included', async t => {
  const result = await stopped(t, `def cleanup():
  try:
    raise ValueError("one step failed")
  except ValueError:
    print("handled")
  time.sleep(5.5)
  print("cleaned up")

try:
  time.sleep(30)
finally:
  cleanup()
print("after")`)
  assert.equal(result.output, 'handled\ncleaned up\n')
})

test('an error raised after the stop is not listed', async t => {
  const result = await stopped(t, 'try:\n  time.sleep(30)\nfinally:\n  1 / 0')
  assert.equal(result.output, '')
})

test('the cleanup of a generator that the stop closes runs to its end and leaves no text of its own', async t => {
  const result = await stopped(t, `def frames():
  try:
    while True:
      yield 1
  finally:
    try:
      print("closing")
    except ValueError:
      pass
    print("closed")
for frame in frames():
  time.sleep(30)`)
  assert.equal(result.output, 'closing\nclosed\n')
})

test('a second stop also ends the cleanup', async t => {
  const { kernel } = await startKernel(t)
  const result = await kernel.run(`import time
try:
  time.sleep(30)
finally:
  print("cleaning")
  time.sleep(30)
  print("cleaned up")`, { timeoutMs: 200, signal: AbortSignal.timeout(800) })
  assert.equal(result.interrupted, 'timeout')
  assert.equal(result.killed, undefined)
  assert.equal(result.output, 'cleaning\n')
  assert.ok(result.elapsedMs < 3000, `took ${result.elapsedMs} ms`)
})

test('a stop reaches code that runs a shell command or gave Ctrl+C back to the system', async t => {
  const shell = await stopped(t, 'os.system("sleep 0.6")\nprint("after")')
  assert.equal(shell.output, '')
  const handler = await stopped(t, 'signal.signal(signal.SIGINT, signal.SIG_DFL)\ntime.sleep(30)\nprint("after")')
  assert.equal(handler.output, '')
})

test('code that has not stopped 60 seconds after the stop is ended with its process, and the next run works', async t => {
  const { kernel } = await startKernel(t)
  assert.equal(kernel.killAfterMs, 60000)
  kernel.killAfterMs = 500
  const stuck = await kernel.run('print("computing")\nsum(range(10**12))', { timeoutMs: 200 })
  assert.equal(stuck.ok, false)
  assert.equal(stuck.interrupted, 'timeout')
  assert.equal(stuck.killed, true)
  assert.equal(stuck.crashed, undefined)
  assert.equal(stuck.output, 'computing\n')
  assert.ok(stuck.elapsedMs < 3000, `took ${stuck.elapsedMs} ms`)
  const next = await kernel.run('print("again")')
  assert.equal(next.output, 'again\n')
  assert.equal(next.crashedEarlier, undefined)

  const endless = await kernel.run('import time\ntry:\n  time.sleep(30)\nfinally:\n  while True: time.sleep(0.1)', { timeoutMs: 200 })
  assert.equal(endless.killed, true)
})
