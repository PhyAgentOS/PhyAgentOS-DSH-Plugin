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

test('a stop skips cleanup blocks and their nested handlers', async t => {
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
  assert.equal(result.output, '')
})

test('a stop closes with-managed files and releases their locks', async t => {
  const { kernel } = await startKernel(t)
  const stopped = await kernel.run(`import fcntl, time
with open("stop-lock", "w") as held:
  fcntl.flock(held, fcntl.LOCK_EX)
  time.sleep(30)`, { timeoutMs: 200 })
  assert.equal(stopped.interrupted, 'timeout')
  const next = await kernel.run(`with open("stop-lock", "a") as again:
  fcntl.flock(again, fcntl.LOCK_EX | fcntl.LOCK_NB)
  print(held.closed, "released")`)
  assert.equal(next.output, 'True released\n')
})

test('an error raised after the stop is not listed', async t => {
  const result = await stopped(t, 'try:\n  time.sleep(30)\nfinally:\n  1 / 0')
  assert.equal(result.output, '')
})

test('the cleanup of a generator that the stop closes does not run and leaves no text', async t => {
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
  assert.equal(result.output, '')
})

test('an error of a closed generator is printed when nothing was stopped', async t => {
  const { kernel } = await startKernel(t)
  const result = await kernel.run(`def frames():
  try:
    yield 1
  finally:
    raise ValueError("bad cleanup")
for frame in frames():
  break
print("after")`)
  assert.equal(result.ok, true)
  assert.match(result.output, /Exception ignored[^]*ValueError: bad cleanup[^]*after/)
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
  assert.equal(result.output, '')
  assert.ok(result.elapsedMs < 3000, `took ${result.elapsedMs} ms`)
})

test('a stop reaches code that runs a shell command or gave Ctrl+C back to the system', async t => {
  const shell = await stopped(t, 'os.system("sleep 0.6")\nprint("after")')
  assert.equal(shell.output, '')
  const handler = await stopped(t, 'signal.signal(signal.SIGINT, signal.SIG_DFL)\ntime.sleep(30)\nprint("after")')
  assert.equal(handler.output, '')
})

test('code that has not stopped 5 seconds after the stop is ended with its process, and the next run works', async t => {
  const { kernel } = await startKernel(t)
  assert.equal(kernel.killAfterMs, 5000)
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
  assert.equal(endless.killed, undefined)
})
