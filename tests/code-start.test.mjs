import assert from 'node:assert/strict'
import { test } from 'node:test'

import { setupCode } from './support/code.mjs'

const ok = outputs => ({ status: 'succeeded', outputs })
const ARM = 'arm = forge.skill("forge2-minimal")\n'

test('two started actions run at the same time and wait() returns their outputs', async t => {
  const { operations } = await setupCode(t, {
    'left.move': { semantics: 'action', durationMs: 400, result: ok({ arm: 'left' }) },
    'right.move': { semantics: 'action', durationMs: 400, result: ok({ arm: 'right' }) },
  })
  const result = await operations.codeRun('s', `${ARM}import time
started = time.monotonic()
left = arm.start("left.move")
right = arm.start("right.move")
a = left.wait()
b = right.wait()
print(a, b, time.monotonic() - started < 0.7)`)
  assert.equal(result.ok, true)
  assert.equal(result.output, "{'arm': 'left'} {'arm': 'right'} True\n")
})

test('a refusal raises at start and a failure raises at wait', async t => {
  const { operations } = await setupCode(t, {
    'base.move': { semantics: 'action', http: 400 },
    'gripper.pick': {
      semantics: 'action',
      result: { status: 'failed', error: { code: 'TARGET_NOT_FOUND', message: 'no such target' } },
    },
  })
  const result = await operations.codeRun('s', `${ARM}try:
  arm.start("base.move")
except ToolError as e:
  print("start", e.message)
h = arm.start("gripper.pick")
try:
  h.wait()
except ToolError as e:
  print("wait", e.code, e.invocation_id)`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'start refused by the gateway\nwait TARGET_NOT_FOUND inv-1\n')
})

test('cancel() stops an action, and a session through stop when the gateway cannot cancel it', async t => {
  const { operations, gateway } = await setupCode(t, {
    'base.move': { semantics: 'action', hang: true },
    'base.patrol': { semantics: 'session', hang: true, cancel: 'unsupported' },
  })
  const result = await operations.codeRun('s', `${ARM}m = arm.start("base.move")
p = arm.start("base.patrol")
print(m.cancel(), p.cancel(), m.done())
try:
  m.wait()
except ToolStopped as e:
  print(type(e).__name__, e.invocation_id, m.invocation_id)
print(m.cancel(), m.done(), m)`)
  assert.equal(result.ok, true)
  assert.equal(result.output, `stopped stopped True
ToolStopped inv-1 inv-1
stopped True Call(forge2-minimal base.move, invocation inv-1, stopped)
`)
  assert.equal(gateway.seen.includes('POST /invocations/inv-1/cancel'), true)
  assert.equal(gateway.seen.includes('POST /invocations/inv-2/stop'), true)
})

test('a call can be cancelled while another thread waits for it', async t => {
  const { operations, gateway } = await setupCode(t, { 'base.move': { semantics: 'action', durationMs: 3000 } })
  const result = await operations.codeRun('s', `${ARM}import threading, time
def work():
  try:
    h.wait()
  except ToolStopped as e:
    raised.append(type(e).__name__)
raised = []
h = arm.start("base.move")
thread = threading.Thread(target=work)
thread.start()
time.sleep(0.1)
print(h.done(), h.cancel())
thread.join()
print(raised, h.done(), h.cancel())`)
  assert.equal(result.output, "False stopped\n['ToolStopped'] True stopped\n")
  assert.equal(gateway.seen.includes('POST /invocations/inv-1/cancel'), true)
  assert.ok(result.elapsedMs < 2000)
})

test('threads that wait for two calls see each of them end at its own time', async t => {
  const { operations } = await setupCode(t, {
    'left.move': { semantics: 'action', durationMs: 900, result: ok({ arm: 'left' }) },
    'right.move': { semantics: 'action', durationMs: 200, result: ok({ arm: 'right' }) },
  })
  const result = await operations.codeRun('s', `${ARM}import threading
ended = []
def work(tool):
  ended.append(arm.start(tool).wait()["arm"])
threads = [threading.Thread(target=work, args=[tool]) for tool in ("left.move", "right.move")]
for thread in threads:
  thread.start()
for thread in threads:
  thread.join()
print(ended)`)
  assert.equal(result.output, "['right', 'left']\n")
  assert.ok(result.elapsedMs < 1200)
})

test('several threads can wait for the same call and ask about it while its result is being taken', async t => {
  const { operations } = await setupCode(t, {
    'base.move': { semantics: 'action', durationMs: 100, result: ok({ n: 1 }) },
  })
  const result = await operations.codeRun('s', `${ARM}import threading
answers = set()
def ask(question, h):
  try:
    answers.add(str(question(h)))
  except Exception as error:
    answers.add(repr(error))
def poll(h):
  while not h.done():
    pass
  return h.cancel()
for number in range(10):
  h = arm.start("base.move")
  threads = [threading.Thread(target=ask, args=[question, h]) for question in (lambda h: h.wait(), poll) * 4]
  for thread in threads:
    thread.start()
  for thread in threads:
    thread.join()
print(sorted(answers))`)
  assert.equal(result.output, `['succeeded', "{'n': 1}"]\n`)
})

test('wait(timeout) raises TimeoutError and leaves the call running', async t => {
  const { operations } = await setupCode(t, {
    'base.move': { semantics: 'action', durationMs: 500 },
  })
  const result = await operations.codeRun('s', `${ARM}h = arm.start("base.move")
try:
  h.wait(timeout=0.1)
except TimeoutError:
  print("timeout", h.done())
print(h.wait(), h.done())`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'timeout False\n{} True\n')
})

test('a call handle stays usable in the next runs', async t => {
  const { operations } = await setupCode(t, {
    'base.move': { semantics: 'action', durationMs: 400, result: ok({ arrived: true }) },
  })
  const first = await operations.codeRun('s', `${ARM}h = arm.start("base.move")`)
  assert.equal(first.ok, true)
  const second = await operations.codeRun('s', 'print(h.wait())')
  assert.equal(second.ok, true)
  assert.equal(second.output, "{'arrived': True}\n")
  const third = await operations.codeRun('s', 'print(h.wait(), h.done())')
  assert.equal(third.ok, true)
  assert.equal(third.output, "{'arrived': True} True\n")
})

test('the result names the calls that still run when the code ends, with or without an error', async t => {
  const { operations } = await setupCode(t, {
    'left.move': { semantics: 'action', durationMs: 600, result: ok({ arrived: true }) },
    'right.move': { semantics: 'action', http: 503, error: { code: 'BUSY', message: 'right arm is busy' } },
  })
  const refused = await operations.codeRun('s', `${ARM}left = arm.start("left.move")
right = arm.start("right.move")
left.wait()`)
  assert.equal(refused.ok, false)
  assert.match(refused.output, /right arm is busy/)
  assert.deepEqual(refused.stillRunning, ['forge2-minimal left.move'])
  const later = await operations.codeRun('s', 'print("photo")')
  assert.deepEqual(later.stillRunning, ['forge2-minimal left.move'])
  const waited = await operations.codeRun('s', 'print(left.wait())')
  assert.equal(waited.output, "{'arrived': True}\n")
  assert.equal(waited.stillRunning, undefined)
})

test('a call that ended without wait() and a cancelled one are not named', async t => {
  const { operations } = await setupCode(t, {
    'left.move': { semantics: 'action', durationMs: 50, result: ok({ arrived: true }) },
    'right.move': { semantics: 'action', hang: true },
  })
  const ended = await operations.codeRun('s', `${ARM}import time
left = arm.start("left.move")
while not left.done(): time.sleep(0.02)`)
  assert.equal(ended.stillRunning, undefined)
  const stopped = await operations.codeRun('s', 'right = arm.start("right.move")\ntime.sleep(30)', { timeoutMs: 300 })
  assert.equal(stopped.interrupted, 'timeout')
  assert.equal(stopped.stillRunning, undefined)
})

test('a stop cancels the calls that run in the background', async t => {
  const { operations, gateway } = await setupCode(t, {
    'base.move': { semantics: 'action', hang: true },
  })
  const result = await operations.codeRun('s', `${ARM}import time
h = arm.start("base.move")
time.sleep(30)`, { timeoutMs: 300 })
  assert.equal(result.ok, false)
  assert.equal(result.interrupted, 'timeout')
  assert.equal(result.output, '')
  assert.equal(gateway.seen.includes('POST /invocations/inv-1/cancel'), true)
  const next = await operations.codeRun('s', `try:
  h.wait()
except ToolStopped:
  print("stopped")`)
  assert.equal(next.ok, true)
  assert.equal(next.output, 'stopped\n')
})

test('codeCancel stops what a conversation left running in the background, and nothing of another one', async t => {
  const { operations, gateway } = await setupCode(t, {
    'left.move': { semantics: 'action', hang: true },
    'right.move': { semantics: 'action', hang: true },
  })
  const failed = await operations.codeRun('a', `${ARM}h = arm.start("left.move")\narm.start("no.such_tool")`)
  assert.equal(failed.ok, false)
  await operations.codeRun('b', `${ARM}h = arm.start("right.move")`)
  await operations.codeCancel('a')
  await operations.codeCancel('unknown')
  assert.deepEqual(gateway.seen.filter(request => request.endsWith('/cancel')), ['POST /invocations/inv-1/cancel'])
  const next = await operations.codeRun('a', `try:
  h.wait()
except ToolStopped:
  print("stopped")`)
  assert.equal(next.output, 'stopped\n')
  const other = await operations.codeRun('b', 'print(h.done())')
  assert.equal(other.output, 'False\n')
})

test('reset and the end of a conversation cancel its running calls', async t => {
  const { operations, gateway } = await setupCode(t, {
    'base.move': { semantics: 'action', hang: true },
  })
  await operations.codeRun('a', `${ARM}h = arm.start("base.move")`)
  const reset = await operations.codeRun('a', 'print(h)', { reset: true })
  assert.equal(reset.ok, false)
  assert.match(reset.output, /NameError/)
  assert.equal(gateway.seen.includes('POST /invocations/inv-1/cancel'), true)
  await operations.codeRun('b', `${ARM}h = arm.start("base.move")`)
  await operations.codeDispose('b')
  assert.equal(gateway.seen.includes('POST /invocations/inv-2/cancel'), true)
})

test('a crash of the session cancels its running calls', async t => {
  const { operations, gateway } = await setupCode(t, {
    'base.move': { semantics: 'action', hang: true },
  })
  const result = await operations.codeRun('s', `${ARM}import os
arm.start("base.move")
os._exit(3)`)
  assert.equal(result.crashed, 'exit code 3')
  assert.equal(gateway.seen.includes('POST /invocations/inv-1/cancel'), true)
})

test('an abnormal receipt is judged the same way by a call and by start()', async t => {
  const { operations } = await setupCode(t, {
    'odd.ok': { semantics: 'action', acceptStatus: 200, durationMs: 100, result: ok({ n: 1 }) },
    'odd.blind': { semantics: 'action', noInvocationId: true },
  })
  const direct = await operations.codeRun('s', `${ARM}print(arm.odd.ok(), arm.start("odd.ok").wait())`)
  assert.equal(direct.ok, true)
  assert.equal(direct.output, "{'n': 1} {'n': 1}\n")
  const blind = await operations.codeRun('s', `${ARM}try:
  arm.odd.blind()
except OutcomeUnknown:
  print("unknown")
try:
  arm.start("odd.blind")
except OutcomeUnknown:
  print("unknown")`)
  assert.equal(blind.ok, true)
  assert.equal(blind.output, 'unknown\nunknown\n')
})

test('a failed dispatch response that names an invocation is followed by a call and by start(), and a stop cancels it', async t => {
  const { operations, gateway } = await setupCode(t, {
    'odd.late': { semantics: 'action', acceptStatus: 503, durationMs: 100, result: ok({ n: 1 }) },
    'odd.hang': { semantics: 'action', acceptStatus: 503, hang: true },
  })
  const done = await operations.codeRun('s', `${ARM}print(arm.odd.late(), arm.start("odd.late").wait())`)
  assert.equal(done.ok, true)
  assert.equal(done.output, "{'n': 1} {'n': 1}\n")
  const stopped = await operations.codeRun('s', 'arm.odd.hang()', { timeoutMs: 300 })
  assert.equal(stopped.interrupted, 'timeout')
  assert.equal(gateway.seen.includes('POST /invocations/inv-3/cancel'), true)
})

test('the end of a conversation also cancels an action the gateway accepts only afterwards', async t => {
  const { operations, gateway } = await setupCode(t, {
    'base.move': { semantics: 'action', hang: true, acceptAfterMs: 300 },
  })
  const b = operations.codeRun('b', `${ARM}import time
h = arm.start("base.move")
time.sleep(30)`)
  const c = operations.codeRun('c', `${ARM}arm.base.move()`)
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(gateway.seen.filter(entry => entry === 'POST /tools/base.move:invoke').length, 2)
  await Promise.all([operations.codeDispose('b'), operations.codeDispose('c')])
  assert.equal((await b).interrupted, 'aborted')
  assert.equal((await c).interrupted, 'aborted')
  const cancels = gateway.seen.filter(entry => entry.endsWith('/cancel'))
  assert.deepEqual(cancels.sort(), ['POST /invocations/inv-1/cancel', 'POST /invocations/inv-2/cancel'])
})

test('a call whose cancellation is not confirmed ends as OutcomeUnknown', async t => {
  const { operations } = await setupCode(t, {
    'base.move': { semantics: 'action', hang: true, cancel: 'ignored' },
  })
  const clientFor = operations.clientFor.bind(operations)
  operations.clientFor = async name => Object.assign(await clientFor(name), { cancelGraceMs: 200 })
  const stopped = await operations.codeRun('s', `${ARM}h = arm.start("base.move")
arm.base.move()`, { timeoutMs: 300 })
  assert.equal(stopped.interrupted, 'timeout')
  assert.ok(stopped.elapsedMs < 2000)
  const next = await operations.codeRun('s', `try:
  h.wait()
except OutcomeUnknown as e:
  print(e.retryable, h.cancel())`)
  assert.equal(next.output, 'False unknown\n')
})

test('a stop while start() waits for the gateway to accept still cancels the call', async t => {
  const { operations, gateway } = await setupCode(t, {
    'base.move': { semantics: 'action', hang: true, acceptAfterMs: 300 },
  })
  const result = await operations.codeRun('s', `${ARM}import time
h = arm.start("base.move")
time.sleep(30)`, { timeoutMs: 100 })
  assert.equal(result.interrupted, 'timeout')
  assert.equal(result.output, '')
  assert.equal(gateway.seen.includes('POST /invocations/inv-1/cancel'), true)
})

test('a query can be started too, and start() returns before it finishes', async t => {
  const { operations } = await setupCode(t, {
    'camera.look': { semantics: 'query', durationMs: 300, result: ok({ n: 1 }) },
  })
  const result = await operations.codeRun('s', `${ARM}import time
started = time.monotonic()
h = arm.start("camera.look")
quick = time.monotonic() - started < 0.2
print(quick, h.wait(), h.done(), h.invocation_id)`)
  assert.equal(result.ok, true)
  assert.equal(result.output, "True {'n': 1} True None\n")
})
