import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { eventLog, setupCode } from './support/code.mjs'
import { startGateway } from './support/gateway.mjs'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const wire = bytes => ({ type: 'image', content_type: 'image/png', data: bytes.toString('base64') })
const ok = outputs => ({ status: 'succeeded', outputs })
const ARM = 'arm = forge.skill("forge2-minimal")\n'

test('a failed tool stops the code; what came before comes back, and the log has neither code nor output', async t => {
  const { operations, gateway, home } = await setupCode(t, {
    'camera.look': { semantics: 'query', result: ok({ image: wire(PNG) }) },
    'manipulation.pick': {
      semantics: 'action',
      result: { status: 'failed', error: { code: 'GRASP_SLIPPED_OR_EMPTY', message: 'gripper closed on nothing', retryable: true } },
    },
    'manipulation.place': { semantics: 'action' },
  })
  const result = await operations.codeRun('s', `${ARM}show(arm.camera.look())
print("乐事薯片")
arm.manipulation.pick()
arm.manipulation.place()`)

  assert.equal(result.ok, false)
  assert.equal(result.output, [
    '乐事薯片',
    'Traceback (cell 1):',
    '  line 4: arm.manipulation.pick()',
    'ToolError: GRASP_SLIPPED_OR_EMPTY: gripper closed on nothing [retryable] (forge2-minimal manipulation.pick)',
  ].join('\n'))
  assert.deepEqual(result.images.map(image => [image.name, image.contentType, Buffer.from(image.data)]), [
    ['forge2-minimal camera.look image', 'image/png', PNG],
  ])
  assert.equal(gateway.seen.includes('POST /tools/manipulation.place:invoke'), false)
  await eventLog(home, '"tool":"manipulation.pick"')
  const log = await eventLog(home, '"event":"code.run"')
  const line = JSON.parse(log.split('\n').find(entry => entry.includes('"event":"code.run"')))
  assert.deepEqual(
    [line.session, line.ok, line.images, line.interrupted, line.crashed, line.killed],
    ['s', false, 1, null, null, false],
  )
  assert.equal(log.includes('乐事薯片'), false)
})

test('help(tool) shows the output fields the gateway declares for the tool', async t => {
  const { operations } = await setupCode(t, {
    'gripper.set': {
      semantics: 'action',
      outputSchema: { type: 'object', required: ['width_m'], properties: { width_m: { type: 'number', minimum: 0 } } },
    },
  })
  const result = await operations.codeRun('s', `${ARM}help(arm.gripper.set)`)
  assert.equal(result.output, `gripper.set  action
input: none
output:
  width_m: float  (>= 0)
`)
})

test('an action returns its outputs, and status fields inside them are left to the code', async t => {
  const { operations } = await setupCode(t, {
    'gripper.set': {
      semantics: 'action',
      result: ok({ reached_goal: false, error_code: 'EXECUTION_TIMED_OUT' }),
    },
  })
  const result = await operations.codeRun('s', `${ARM}print(arm.gripper.set())`)
  assert.equal(result.ok, true)
  assert.equal(result.output, "{'reached_goal': False, 'error_code': 'EXECUTION_TIMED_OUT'}\n")
})

test('a call the gateway refuses is a ToolError with what the gateway says', async t => {
  const { operations } = await setupCode(t, {
    'base.move': { semantics: 'action', http: 400, error: { message: 'arguments must be an object' } },
    'base.turn': { semantics: 'action', http: 503, error: { message: 'operation concurrency 1 is exhausted' } },
    'camera.look': {
      semantics: 'query',
      http: 503,
      error: { code: 'FORGE_TOOL_GATEWAY_BUSY', message: 'gateway busy', retryable: true },
    },
  })
  const result = await operations.codeRun('s', `${ARM}for name in ["base.move", "base.turn", "camera.look"]:
  for send in (arm.call, lambda name: arm.start(name).wait()):
    try:
      send(name)
    except ToolError as e:
      print(type(e).__name__, "-", e)`)
  assert.equal(result.ok, true)
  assert.deepEqual(result.output.split('\n'), [
    'ToolError - arguments must be an object (forge2-minimal base.move)',
    'ToolError - arguments must be an object (forge2-minimal base.move)',
    'ToolError - operation concurrency 1 is exhausted (forge2-minimal base.turn)',
    'ToolError - operation concurrency 1 is exhausted (forge2-minimal base.turn)',
    'ToolError - FORGE_TOOL_GATEWAY_BUSY: gateway busy [retryable] (forge2-minimal camera.look)',
    'ToolError - FORGE_TOOL_GATEWAY_BUSY: gateway busy [retryable] (forge2-minimal camera.look)',
    '',
  ])
})

test('a Forge 1 skill is not listed and its handle is refused', async t => {
  const { operations } = await setupCode(t, {}, { forgeVersion: '1' })
  const listed = await operations.codeRun('s', 'print(forge.skills())')
  assert.equal(listed.output, '[]\n')
  const refused = await operations.codeRun('s', 'forge.skill("forge2-minimal")')
  assert.equal(refused.ok, false)
  assert.ok(refused.output.includes('ToolError: FORGE_CODE_FORGE_VERSION: '), refused.output)
})

test('a handle keeps working after its skill was restarted; a tool that is gone since then raises ToolError', async t => {
  const { operations, gateway, runtime } = await setupCode(t, {
    'camera.look': { semantics: 'query', result: ok({ n: 1 }) },
    'base.move': { semantics: 'action' },
  })
  await operations.codeRun('s', `${ARM}arm.camera.look()`)
  const restarted = await startGateway(t, {
    'camera.look': { semantics: 'query', result: ok({ n: 2 }) },
    'base.turn': { semantics: 'action' },
  })
  runtime.startedAt = '2026-12-18T00:00:00.000Z'
  runtime.gatewayUrl = restarted.url
  const result = await operations.codeRun('s', `print(arm.camera.look())
for name in ["base.move", "base.turn"]:
  try:
    print(arm.call(name))
  except ToolError as e:
    print(type(e).__name__, "-", e)
print(forge.skill("forge2-minimal").base.turn())`)
  assert.equal(result.ok, true)
  assert.equal(result.output, `{'n': 2}
ToolError - ToolSpec not found (forge2-minimal base.move)
ToolError - FORGE_CODE_UNKNOWN_TOOL: forge2-minimal has no tool 'base.turn' (forge2-minimal base.turn)
{}
`)
  assert.equal(gateway.seen.filter(entry => entry.includes(':invoke')).length, 1)
})

test('a tool the skill does not have is refused without asking the gateway', async t => {
  const { operations, gateway } = await setupCode(t, {
    'camera.look': { semantics: 'query', result: ok({ n: 1 }) },
  })
  const result = await operations.codeRun('s', `${ARM}try:
  arm.call("camera.lok")
except ToolError as e:
  print(e.code)
try:
  arm.start("motion.fly")
except ToolError as e:
  print(e.code)`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'FORGE_CODE_UNKNOWN_TOOL\nFORGE_CODE_UNKNOWN_TOOL\n')
  assert.equal(gateway.seen.some(entry => entry.includes(':invoke')), false)
  const uncaught = await operations.codeRun('s', 'arm.call("motion.fly")')
  assert.ok(uncaught.output.includes("ToolError: FORGE_CODE_UNKNOWN_TOOL: forge2-minimal has no tool 'motion.fly'"), uncaught.output)
})

test('a skill stopped between two runs makes the old handle fail in a way the code can catch', async t => {
  const { operations, runtime } = await setupCode(t, {
    'camera.look': { semantics: 'query', result: ok({}) },
  })
  const first = await operations.codeRun('s', `${ARM}print(forge.skills())`)
  assert.equal(first.output, "['forge2-minimal']\n")
  runtime.status = 'stopped'
  const second = await operations.codeRun('s', `try:
  arm.camera.look()
except ToolError as e:
  print(e.code)`)
  assert.equal(second.ok, true)
  assert.equal(second.output, 'FORGE_RUNTIME_STALE\n')
})

test('the time limit cancels the action that is running', async t => {
  const { operations, gateway } = await setupCode(t, {
    'base.move': { semantics: 'action', hang: true },
  })
  const result = await operations.codeRun('s', `${ARM}arm.base.move()`, { timeoutMs: 300 })
  assert.equal(result.interrupted, 'timeout')
  assert.equal(result.killed, undefined)
  assert.equal(result.output, '')
  assert.equal(gateway.seen.includes('POST /invocations/inv-1/cancel'), true)
})

test('a stop abandons a running query', async t => {
  const { operations } = await setupCode(t, {
    'perception.locate': { semantics: 'query', durationMs: 5000 },
  })
  const result = await operations.codeRun('s', `${ARM}arm.perception.locate()`, { timeoutMs: 300 })
  assert.equal(result.interrupted, 'timeout')
  assert.equal(result.output, '')
  assert.ok(result.elapsedMs < 2000, `expected the run to end quickly, took ${result.elapsedMs}ms`)
})

test('a call that a stop overtakes before it is sent is not sent', async t => {
  const { operations, gateway, runtime } = await setupCode(t, {
    'base.move': { semantics: 'action' },
    'camera.look': { semantics: 'query' },
  })
  await operations.codeRun('s', ARM)
  operations.runtime.status = async () => {
    await new Promise(resolve => setTimeout(resolve, 300))
    return runtime
  }
  for (const code of ['arm.base.move()', 'arm.start("base.move")', 'arm.start("camera.look").wait()']) {
    const result = await operations.codeRun('s', code, { timeoutMs: 100 })
    assert.equal(result.interrupted, 'timeout')
  }
  assert.equal(gateway.seen.some(entry => entry.includes(':invoke')), false)
})

test('without an event stream the call waits by polling until the action ends', async t => {
  const { operations } = await setupCode(t, {
    'base.move': { semantics: 'action', events: false, durationMs: 300, result: ok({ arrived: true }) },
  })
  const result = await operations.codeRun('s', `${ARM}print(arm.base.move())`)
  assert.equal(result.ok, true)
  assert.equal(result.output, "{'arrived': True}\n")
})

test('a query from forge_code has no client time limit, sends no timeout_ms and does not fetch the tool list again', async t => {
  const { operations, gateway } = await setupCode(t, {
    'camera.look': { semantics: 'query', durationMs: 300, result: ok({ n: 1 }) },
  }, {}, { callTimeoutMs: 100 })
  const result = await operations.codeRun('s', `${ARM}arm.camera.look(); print(arm.camera.look())`)
  assert.equal(result.ok, true)
  assert.equal(result.output, "{'n': 1}\n")
  assert.equal(gateway.seen.filter(entry => entry === 'GET /tools').length, 1)
  const body = gateway.bodies['POST /tools/camera/look:invoke']
  assert.ok(body !== undefined)
  assert.equal('timeout_ms' in body, false)
})

test('each conversation has its own variables and reset, and they do not wait for each other', async t => {
  const { operations } = await setupCode(t, {})
  await operations.codeRun('a', 'x = 1')
  const missing = await operations.codeRun('b', 'print(x)')
  assert.equal(missing.ok, false)
  assert.match(missing.output, /NameError/)
  const kept = await operations.codeRun('a', 'print(x)')
  assert.equal(kept.output, '1\n')
  await operations.codeRun('b', 'y = 2')
  await operations.codeRun('b', '1', { reset: true })
  const after = await operations.codeRun('a', 'print(x)')
  assert.equal(after.output, '1\n')
  const gone = await operations.codeRun('b', 'print(y)')
  assert.equal(gone.ok, false)
  assert.match(gone.output, /NameError/)

  const slow = operations.codeRun('a', 'import time\ntime.sleep(0.5)')
  await new Promise(resolve => setTimeout(resolve, 100))
  const started = Date.now()
  const other = await operations.codeRun('b', 'print(1 + 1)')
  const elapsed = Date.now() - started
  assert.equal(other.output, '2\n')
  assert.ok(elapsed < 400, `expected b to finish while a sleeps, took ${elapsed}ms`)
  const slowResult = await slow
  assert.equal(slowResult.ok, true)
})

test('codeDispose ends one conversation, or all of them', async t => {
  const { operations } = await setupCode(t, {})
  const pidOf = async session => Number((await operations.codeRun(session, 'import os; print(os.getpid())')).output.trim())
  const alive = pid => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const a = await pidOf('a')
  const b = await pidOf('b')
  assert.ok(Number.isInteger(a) && a > 0)
  assert.ok(Number.isInteger(b) && b > 0)
  assert.equal(alive(a), true)
  assert.equal(alive(b), true)
  await operations.codeDispose('a')
  assert.equal(alive(a), false)
  assert.equal(alive(b), true)
  await operations.codeDispose()
  assert.equal(alive(b), false)
})

test('a session runs in the directory given with the code, or in the runtime directory without one', async t => {
  const { operations, home } = await setupCode(t, {})
  const project = await realpath(await mkdtemp(join(tmpdir(), 'forge-code-project-')))
  t.after(() => rm(project, { recursive: true, force: true }))
  const code = 'import os\nprint(os.getcwd())'
  const given = await operations.codeRun('a', code, { cwd: project })
  assert.equal(given.output, `${project}\n`)
  const own = await operations.codeRun('b', code)
  assert.equal(own.output, `${join(await realpath(home), 'runtime', 'code')}\n`)
})
