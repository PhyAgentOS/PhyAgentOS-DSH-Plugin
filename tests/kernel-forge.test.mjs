import assert from 'node:assert/strict'
import { test } from 'node:test'

import { startKernel } from './support/kernel.mjs'

const SPECS = [
  {
    tool_id: 'motion.move_pose',
    semantics: 'action',
    description: 'Move one arm. Long text that is not shown.',
    input_schema: {
      type: 'object',
      required: ['arm'],
      properties: {
        arm: { type: 'string', enum: ['left', 'right'] },
        xyz: { type: 'array', items: { type: 'number' } },
        speed: { anyOf: [{ type: 'number' }, { type: 'null' }], default: 0.1, description: 'm/s' },
        frame: { $ref: '#/$defs/Frame' },
      },
      $defs: { Frame: { type: 'string', enum: ['base', 'tool'] } },
    },
    output_schema: { type: 'object', properties: { reached: { type: 'boolean' } }, required: ['reached'] },
  },
  { tool_id: 'motion.home', semantics: 'action', description: 'Go home.', input_schema: { type: 'object', properties: {} } },
  { tool_id: 'camera.look', semantics: 'query', description: 'Take a picture.', input_schema: { type: 'object', properties: {} } },
  { tool_id: 'manipulation.pick', semantics: 'action' },
  { tool_id: 'weird-id', semantics: 'query' },
]
const MOVE_POSE = "motion.move_pose(arm: 'left'|'right', xyz?: list[float], speed: float = 0.1, frame?: 'base'|'tool')"
const ARM = 'arm = forge.skill("dual-arm")\n'

const LISTING_A = `dual-arm (5 tools)
  camera.look()  query  Take a picture.
  manipulation.pick(...)  action
  motion.home()  action  Go home.
  ${MOVE_POSE}  action  Move one arm.
  weird-id(...)  query
`
const LISTING_B = `dual-arm motion (2 tools)
  motion.home()  action  Go home.
  ${MOVE_POSE}  action  Move one arm.
`
const MOVE_POSE_HELP = `motion.move_pose  action
Move one arm. Long text that is not shown.
input:
  arm: 'left'|'right'
  xyz?: list[float]
  speed?: float|None = 0.1  m/s
  frame?: 'base'|'tool'
output:
  reached: bool
`
const MOTION_HELP = `motion.home  action
Go home.
input: none

${MOVE_POSE_HELP}`
const ARM_HELP = `camera.look  query
Take a picture.
input: none

manipulation.pick  action
input: not declared

${MOTION_HELP}
weird-id  query
input: not declared
`

function host(replies = {}) {
  const calls = []
  const dispatch = async (method, params, signal) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: SPECS }
    if (method === 'tool') {
      calls.push(params)
      const reply = replies[params.tool]
      if (typeof reply === 'function') return reply(params, signal)
      return reply ?? { ok: true, value: { done: true } }
    }
    throw new Error(`unexpected method ${method}`)
  }
  return { dispatch, toolCalls: () => calls }
}

function failed(kind, code, message, more = {}) {
  return {
    ok: false,
    error: {
      kind,
      ...(code === undefined ? {} : { code }),
      message,
      skill: 'dual-arm',
      tool: 'manipulation.pick',
      ...more,
    },
  }
}

function untilStopped(reply) {
  return (method, params, signal) => {
    if (method === 'skills') return Promise.resolve({ ok: true, value: ['dual-arm'] })
    if (method === 'tools') return Promise.resolve({ ok: true, value: SPECS })
    if (method !== 'tool') return Promise.reject(new Error(`unexpected method ${method}`))
    return new Promise(resolve => {
      const done = () => resolve(reply)
      if (signal.aborted) done()
      else signal.addEventListener('abort', done, { once: true })
    })
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

test('forge.skills() lists the running skills', async t => {
  const { dispatch } = host()
  const { kernel } = await startKernel(t, dispatch)
  const result = await kernel.run('print(forge.skills())')
  assert.equal(result.ok, true)
  assert.equal(result.output, "['dual-arm']\n")
})

test('a tool id is an attribute path and keyword arguments are its arguments', async t => {
  const h = host()
  const { kernel } = await startKernel(t, h.dispatch)
  const result = await kernel.run(`${ARM}print(arm.motion.move_pose(arm="left", xyz=[0.3, 0.1, 0.2]))`)
  assert.equal(result.ok, true)
  assert.equal(result.output, "{'done': True}\n")
  assert.deepEqual(h.toolCalls(), [{
    skill: 'dual-arm',
    tool: 'motion.move_pose',
    arguments: { arm: 'left', xyz: [0.3, 0.1, 0.2] },
  }])
})

test('call() takes any tool id, and a dict for keys that are not Python names', async t => {
  const h = host()
  const { kernel } = await startKernel(t, h.dispatch)
  const result = await kernel.run(`${ARM}arm.call("weird-id", {"from": 1}, to=2)`)
  assert.equal(result.ok, true)
  assert.deepEqual(h.toolCalls()[0].arguments, { from: 1, to: 2 })
})

test('array-like arguments become lists; NaN and other values JSON cannot carry are errors of the cell', async t => {
  const h = host()
  const { kernel } = await startKernel(t, h.dispatch)
  const first = await kernel.run(`${ARM}class Array:
  def tolist(self):
    return [1.5, 2.5]
arm.motion.move_pose(arm="left", xyz=Array())`)
  assert.equal(first.ok, true)
  assert.deepEqual(h.toolCalls(), [{
    skill: 'dual-arm',
    tool: 'motion.move_pose',
    arguments: { arm: 'left', xyz: [1.5, 2.5] },
  }])
  const badObject = await kernel.run('arm.motion.move_pose(arm=object())')
  assert.equal(badObject.ok, false)
  assert.match(badObject.output, /TypeError/)
  assert.equal(h.toolCalls().length, 1)
  const nan = await kernel.run('arm.motion.move_pose(arm="left", xyz=[float("nan")])')
  assert.equal(nan.ok, false)
  assert.match(nan.output, /ValueError/)
  assert.equal(h.toolCalls().length, 1)
  const after = await kernel.run('print(1 + 1)')
  assert.equal(after.ok, true)
  assert.equal(after.output, '2\n')
})

test('print(handle) lists the tools, help(tool) shows one in detail; types read anyOf, $ref and defaults', async t => {
  const { dispatch } = host()
  const { kernel } = await startKernel(t, dispatch)
  const printed = await kernel.run(`${ARM}print(arm)`)
  assert.equal(printed.ok, true)
  assert.equal(printed.output, LISTING_A)
  const helped = await kernel.run('help(arm.motion.move_pose)')
  assert.equal(helped.ok, true)
  assert.equal(helped.output, MOVE_POSE_HELP)
})

test('the fields of an object parameter are listed, in lists, behind $ref and beside null too', async t => {
  const spec = {
    tool_id: 'motion.follow',
    semantics: 'action',
    description: 'Follow a path.',
    input_schema: {
      type: 'object',
      required: ['delta', 'steps'],
      properties: {
        delta: {
          type: 'object',
          required: ['x', 'y'],
          properties: { x: { type: 'number' }, y: { type: 'number' }, frame: { type: 'string', enum: ['base', 'tool'] } },
        },
        steps: { type: 'array', items: { $ref: '#/$defs/Step' } },
        turn: { anyOf: [{ type: 'null' }, { type: 'object', required: ['z'], properties: { z: { type: 'number' } } }] },
        held: { type: 'object' },
      },
      $defs: {
        Step: {
          type: 'object',
          required: ['name'],
          properties: { name: { type: 'string' }, then: { $ref: '#/$defs/Step' } },
        },
      },
    },
  }
  const { kernel } = await startKernel(t, async method => ({ ok: true, value: method === 'tools' ? [spec] : ['dual-arm'] }))
  const delta = "{x: float, y: float, frame?: 'base'|'tool'}"
  const steps = 'list[{name: str, then?: Step}]'
  const printed = await kernel.run(`${ARM}print(arm)`)
  assert.equal(printed.output, `dual-arm (1 tool)
  motion.follow(delta: ${delta}, steps: ${steps}, turn?: {z: float}, held?: dict)  action  Follow a path.
`)
  const helped = await kernel.run('help(arm.motion.follow)')
  assert.equal(helped.output, `motion.follow  action
Follow a path.
input:
  delta: ${delta}
  steps: ${steps}
  turn?: {z: float}|None
  held?: dict
`)
})

test('help(tool) shows everything the skill says about a field: range, default, null, description and other rules', async t => {
  const spec = {
    tool_id: 'motion.follow',
    semantics: 'action',
    description: 'Follow a path.\n',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['steps'],
      anyOf: [{ required: ['offset'] }, { required: ['limits'] }],
      properties: {
        steps: { type: 'array', minItems: 1, items: { $ref: '#/$defs/Step' }, description: 'In order.' },
        offset: {
          type: ['object', 'null'],
          required: ['x', 'y'],
          properties: { x: { type: 'number' }, y: { type: 'number' } },
          description: 'In metres.',
        },
        limits: { type: 'array', maxItems: 2, items: { type: 'number', minimum: 0, exclusiveMaximum: 1.5 } },
        mode: { type: 'string', pattern: '^[a-z]+$', default: 'auto' },
        joints: { type: 'object', additionalProperties: { type: 'number' } },
        labels: { type: 'array', items: { type: ['string', 'null'] } },
        reference: { const: 'current' },
      },
      $defs: {
        Step: {
          type: 'object',
          required: ['duration_s'],
          properties: {
            vx: { type: 'number', description: 'Forward +, m/s.' },
            duration_s: { type: 'number', maximum: 30, exclusiveMinimum: 0 },
            then: { $ref: '#/$defs/Step' },
          },
        },
      },
    },
    output_schema: {
      type: 'object',
      properties: { reached: { type: 'object', properties: { error_m: { type: ['number', 'null'] } } } },
    },
  }
  const { kernel } = await startKernel(t, async method => ({ ok: true, value: method === 'tools' ? [spec] : ['dual-arm'] }))
  const helped = await kernel.run(`${ARM}help(arm.motion.follow)`)
  assert.equal(helped.output, `motion.follow  action
Follow a path.
input:  (anyOf [{"required": ["offset"]}, {"required": ["limits"]}])
  steps: list[dict]  (minItems 1)  In order.
    vx?: float  Forward +, m/s.
    duration_s: float  (> 0, <= 30)
    then?: Step
  offset?: {x: float, y: float}|None  In metres.
  limits?: list[float]  (maxItems 2, each >= 0, each < 1.5)
  mode?: str = 'auto'  (pattern "^[a-z]+$")
  joints?: dict  (additionalProperties {"type": "number"})
  labels?: list[str|None]
  reference?: 'current'
output:
  reached?: dict
    error_m?: float|None
`)
})

test('print() of a group lists its tools; help() of a group or a handle shows each tool in detail', async t => {
  const { dispatch } = host()
  const { kernel } = await startKernel(t, dispatch)
  const printed = await kernel.run(`${ARM}print(arm.motion)`)
  assert.equal(printed.ok, true)
  assert.equal(printed.output, LISTING_B)
  const group = await kernel.run('help(arm.motion)')
  assert.equal(group.output, MOTION_HELP)
  const all = await kernel.run('help(arm)')
  assert.equal(all.output, ARM_HELP)
})

test('help() explains call() and start() of a handle', async t => {
  const { dispatch } = host()
  const { kernel } = await startKernel(t, dispatch)
  const called = await kernel.run(`${ARM}help(arm.call)`)
  assert.match(called.output, /wait until it has finished and return its outputs/)
  const started = await kernel.run('help(arm.start)')
  assert.match(started.output, /return at once/)
  assert.match(started.output, /wait\(timeout=None\) returns the outputs, cancel\(\) stops the tool/)
})

test('names starting with _ are not tools', async t => {
  const { dispatch } = host()
  const { kernel } = await startKernel(t, dispatch)
  const hidden = await kernel.run(`${ARM}print([hasattr(arm, "_repr_html_"), hasattr(arm.motion, "_x")])`)
  assert.equal(hidden.ok, true)
  assert.equal(hidden.output, '[False, False]\n')
})

test('a failed tool raises ToolError and, uncaught, the rest of the code does not run', async t => {
  const h = host({
    'manipulation.pick': failed('failed', 'GRASP_SLIPPED_OR_EMPTY', 'gripper closed on nothing', {
      retryable: true,
      details: { width: 0 },
      invocationId: 'inv-3',
    }),
  })
  const { kernel } = await startKernel(t, h.dispatch)
  const result = await kernel.run(`${ARM}arm.manipulation.pick()\narm.camera.look()`)
  assert.equal(result.ok, false)
  assert.equal(result.output, 'Traceback (cell 1):\n  line 2: arm.manipulation.pick()\nToolError: GRASP_SLIPPED_OR_EMPTY: gripper closed on nothing [retryable] (dual-arm manipulation.pick)\ndetails: {"width": 0}')
  assert.deepEqual(h.toolCalls().map(call => call.tool), ['manipulation.pick'])
  const caught = await kernel.run(`try:
  arm.manipulation.pick()
except ToolError as e:
  print(e.code, e.retryable, e.details, e.skill, e.tool, e.invocation_id)`)
  assert.equal(caught.ok, true)
  assert.equal(caught.output, "GRASP_SLIPPED_OR_EMPTY True {'width': 0} dual-arm manipulation.pick inv-3\n")
})

test('a caught ToolError prints its code and details, with str() and with repr()', async t => {
  const h = host({
    'motion.move_pose': failed('failed', 'MOTION_INVALID_ARGUMENT', 'resolve requires exactly the documented arguments', {
      details: { missing: ['axis_angle_rad'] },
      tool: 'motion.move_pose',
    }),
    'motion.home': failed('unknown', undefined, 'connection lost', { tool: 'motion.home' }),
  })
  const { kernel } = await startKernel(t, h.dispatch)
  const result = await kernel.run(`${ARM}for tool in ["motion.move_pose", "motion.home"]:
  try:
    arm.call(tool)
  except Exception as e:
    print(e)
    print({"error": e})`)
  assert.equal(result.ok, true)
  assert.equal(result.output, String.raw`MOTION_INVALID_ARGUMENT: resolve requires exactly the documented arguments (dual-arm motion.move_pose)
details: {"missing": ["axis_angle_rad"]}
{'error': ToolError('MOTION_INVALID_ARGUMENT: resolve requires exactly the documented arguments (dual-arm motion.move_pose)\ndetails: {"missing": ["axis_angle_rad"]}')}
connection lost (dual-arm motion.home)
{'error': OutcomeUnknown('connection lost (dual-arm motion.home)')}
`)
})

test('a name that is neither a tool nor a group of tools is an AttributeError that says how to list the tools', async t => {
  const h = host()
  const { kernel } = await startKernel(t, h.dispatch)
  const probed = await kernel.run(`${ARM}print([hasattr(arm, name) for name in ["motion", "camera", "get", "mot"]])
print([hasattr(arm.motion, name) for name in ["home", "move_pose", "move", "fly"]])
print(hasattr(arm.motion.home, "look"))`)
  assert.equal(probed.output, '[True, True, False, False]\n[True, True, False, False]\nFalse\n')
  const group = await kernel.run('arm.tool_specs')
  assert.equal(group.ok, false)
  assert.equal(group.output, `Traceback (cell 2):
  line 1: arm.tool_specs
AttributeError: dual-arm has no tool or group 'tool_specs'; print(forge.skill("dual-arm")) lists the tools`)
  const tool = await kernel.run('arm.motion.fly()')
  assert.equal(tool.output, `Traceback (cell 3):
  line 1: arm.motion.fly()
AttributeError: dual-arm has no tool or group 'motion.fly'; print(forge.skill("dual-arm")) lists the tools`)
  assert.deepEqual(h.toolCalls(), [])
})

test('a tool may have a parameter named tool_id', async t => {
  const sent = []
  const { kernel } = await startKernel(t, async (method, params) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: SPECS }
    sent.push([method, params.tool, params.arguments])
    return { ok: true, value: method === 'start' ? { call: 1 } : null }
  })
  const result = await kernel.run(`${ARM}arm.manipulation.pick(tool_id=2)\narm.start("manipulation.pick", tool_id=3)`)
  assert.equal(result.output, '')
  assert.deepEqual(sent, [
    ['tool', 'manipulation.pick', { tool_id: 2 }],
    ['start', 'manipulation.pick', { tool_id: 3 }],
  ])
})

test('OutcomeUnknown is a ToolError that "except Exception" catches', async t => {
  const h = host({
    'manipulation.pick': failed('unknown', 'OUTCOME_UNKNOWN', 'the action did not finish', {
      retryable: true,
      invocationId: 'inv-9',
    }),
  })
  const { kernel } = await startKernel(t, h.dispatch)
  const result = await kernel.run(`${ARM}try:
  arm.manipulation.pick()
except Exception as e:
  caught = e
print(type(caught).__name__, isinstance(caught, ToolError), caught.invocation_id)`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'OutcomeUnknown True inv-9\n')
  const retryable = await kernel.run('print(caught.retryable)')
  assert.equal(retryable.output, 'False\n')
})

test('ToolStopped is a ToolError that "except Exception" catches', async t => {
  const h = host({
    'manipulation.pick': failed('stopped', undefined, 'the action was stopped', {
      invocationId: 'inv-9',
    }),
  })
  const { kernel } = await startKernel(t, h.dispatch)
  const result = await kernel.run(`${ARM}try:
  arm.manipulation.pick()
except Exception as e:
  caught = e
print(type(caught).__name__, isinstance(caught, ToolError), caught.invocation_id)`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'ToolStopped True inv-9\n')
  const retryable = await kernel.run('print(caught.retryable)')
  assert.equal(retryable.output, 'False\n')
})

test('threads of the code call tools at the same time, and each gets its own answer', async t => {
  let inFlight = 0
  let maxInFlight = 0
  let count = 0
  const dispatch = async (method, params) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: SPECS }
    if (method === 'tool') {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      count += 1
      await delay(50 * params.arguments.number)
      inFlight -= 1
      return { ok: true, value: { number: params.arguments.number } }
    }
    throw new Error(`unexpected method ${method}`)
  }
  const { kernel } = await startKernel(t, dispatch)
  const result = await kernel.run(`${ARM}import threading
results = []
def work(number):
  results.append((number, arm.camera.look(number=number)["number"]))
threads = [threading.Thread(target=work, args=[number]) for number in (3, 1, 2)]
for thread in threads:
  thread.start()
for thread in threads:
  thread.join()
print(results)`)
  assert.equal(result.output, '[(1, 1), (2, 2), (3, 3)]\n')
  assert.equal(count, 3)
  assert.equal(maxInFlight, 3)
})

test('a tool called in a child process is an error that says what to use instead, and is not sent', async t => {
  const h = host()
  const { kernel } = await startKernel(t, h.dispatch)
  const result = await kernel.run(`${ARM}import multiprocessing
def work(side):
  try:
    arm.motion.move_pose(arm=side)
  except RuntimeError as error:
    return str(error)
with multiprocessing.get_context("fork").Pool(2) as pool:
  print(set(pool.map(work, ["left", "right"])))
print(arm.camera.look())`, { timeoutMs: 5000 })
  assert.equal(result.output, `{'tools cannot be called in a child process; use start() or threads to do several things at once'}
{'done': True}
`)
  assert.deepEqual(h.toolCalls().map(call => call.tool), ['camera.look'])
})

test('an uncaught error of a thread names the thread and only the lines of the code', async t => {
  const { kernel } = await startKernel(t, host({ 'manipulation.pick': failed('failed', 'EMPTY', 'nothing there') }).dispatch)
  const result = await kernel.run(`${ARM}import sys, threading
def work():
  arm.manipulation.pick()
for target in (work, sys.exit):
  thread = threading.Thread(target=target, name="left arm")
  thread.start()
  thread.join()
print("after")`)
  assert.equal(result.ok, true)
  assert.equal(result.output, `Exception in thread left arm:
Traceback (cell 1):
  line 4: arm.manipulation.pick()
ToolError: EMPTY: nothing there (dual-arm manipulation.pick)
after
`)
})

test('forge can be imported, which changes nothing', async t => {
  const { kernel } = await startKernel(t, host().dispatch)
  const result = await kernel.run('import forge\nprint(forge.skills())\nfrom forge import skill\nprint(skill("dual-arm").camera.look())')
  assert.equal(result.output, "['dual-arm']\n{'done': True}\n")
})

test('a thread that keeps calling tools does not keep the code from ending', async t => {
  const { kernel } = await startKernel(t, async method => {
    if (method === 'tool') await delay(5)
    return { ok: true, value: method === 'tools' ? SPECS : { done: true } }
  })
  const result = await kernel.run(`${ARM}import threading, time
def work():
  try:
    while True:
      arm.camera.look()
  except RuntimeError as error:
    refused.append(str(error))
refused = []
threads = [threading.Thread(target=work) for _ in range(3)]
for thread in threads:
  thread.start()
time.sleep(0.1)`)
  assert.equal(result.ok, true)
  assert.ok(result.elapsedMs < 2000)
  const after = await kernel.run('for thread in threads:\n  thread.join()\nprint(refused)')
  assert.equal(after.output, `${"['tools can only be called while code is running'".concat(", 'tools can only be called while code is running'".repeat(2))}]\n`)
})

test('the code is not over while a call started by one of its threads is running', async t => {
  let finished = false
  const dispatch = async (method, params) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: SPECS }
    if (method === 'tool') {
      await delay(300)
      finished = true
      return { ok: true, value: { done: true } }
    }
    throw new Error(`unexpected method ${method}`)
  }
  const { kernel } = await startKernel(t, dispatch)
  const result = await kernel.run(`${ARM}import threading, time
thread = threading.Thread(target=arm.camera.look)
thread.start()
time.sleep(0.1)`)
  assert.equal(result.ok, true)
  assert.equal(finished, true)
})

test('after a stop no tool call of the code is sent, whether it cleans up, retries or goes on', async t => {
  const pick = untilStopped(failed('stopped', undefined, 'the action was stopped'))
  for (const code of [
    'try:\n  arm.manipulation.pick()\nfinally:\n  print("cleanup")\n  arm.camera.look()',
    'try:\n  arm.manipulation.pick()\nexcept KeyboardInterrupt:\n  print("cleanup")\narm.camera.look()',
    'for attempt in range(3):\n  try:\n    arm.manipulation.pick()\n  except:\n    pass\nprint("cleanup")',
    'h = arm.start("motion.home")\ntry:\n  time.sleep(30)\nfinally:\n  print("cleanup")\n  h.cancel()',
  ]) {
    const seen = []
    const { kernel } = await startKernel(t, async (method, params, signal) => {
      if (method === 'start') return { ok: true, value: { call: 'c1' } }
      if (method !== 'skills' && method !== 'tools') seen.push(params.tool ?? method)
      return pick(method, params, signal)
    })
    const result = await kernel.run(`${ARM}import time\n${code}`, { timeoutMs: 200 })
    assert.equal(result.interrupted, 'timeout', code)
    assert.equal(result.output, '', code)
    assert.deepEqual(seen, code.includes('pick') ? ['manipulation.pick'] : [], code)
    assert.ok(result.elapsedMs < 3000, code)
  }
})

test('a stop interrupts the code at once, and the result comes when the calls have ended', async t => {
  let ended = false
  const { kernel } = await startKernel(t, async (method, params, signal) => {
    if (method !== 'tool') return { ok: true, value: SPECS }
    await new Promise(resolve => signal.addEventListener('abort', resolve))
    await delay(600)
    ended = true
    return failed('stopped', undefined, 'the action was stopped')
  })
  const started = Date.now()
  const result = await kernel.run(`${ARM}import time
started = time.monotonic()
try:
  arm.manipulation.pick()
finally:
  print(time.monotonic() - started < 0.6)`, { timeoutMs: 200 })
  assert.equal(result.output, '')
  assert.equal(ended, true)
  assert.ok(Date.now() - started >= 750)
})

test('a stop reaches code that has left a call by itself and calls no tool any more', async t => {
  const { kernel } = await startKernel(t, untilStopped(failed('stopped', undefined, 'the action was stopped')))
  const result = await kernel.run(`${ARM}import signal, time
def give_up(number, frame):
  raise TimeoutError
signal.signal(signal.SIGALRM, give_up)
signal.setitimer(signal.ITIMER_REAL, 0.1)
try:
  arm.manipulation.pick()
except TimeoutError:
  print("gave up")
while True:
  time.sleep(0.01)`, { timeoutMs: 400 })
  assert.equal(result.interrupted, 'timeout')
  assert.equal(result.killed, undefined)
  assert.equal(result.output, 'gave up\n')
  assert.ok(result.elapsedMs < 3000)
})

test('a call that reaches the host after a stop is not sent, even when the code does not notice the stop', async t => {
  const h = host()
  const { kernel } = await startKernel(t, h.dispatch)
  const result = await kernel.run(`import signal, time
arm = forge.skill("dual-arm")
signal.signal(signal.SIGUSR1, signal.SIG_IGN)
time.sleep(0.4)
print("before")
arm.camera.look()
print("after")`, { timeoutMs: 200 })
  assert.equal(result.interrupted, 'timeout')
  assert.equal(result.killed, undefined)
  assert.equal(result.output, 'before\n')
  assert.deepEqual(h.toolCalls(), [])
})

test('a stop while a thread of the code waits for a tool also interrupts the main thread', async t => {
  const pick = untilStopped(failed('stopped', undefined, 'the action was stopped'))
  const dispatch = async (method, params, signal) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: SPECS }
    if (method === 'tool') return pick(method, params, signal)
    throw new Error(`unexpected method ${method}`)
  }
  const { kernel } = await startKernel(t, dispatch)
  const result = await kernel.run(`import threading, time
arm = forge.skill("dual-arm")
threading.Thread(target=arm.manipulation.pick).start()
time.sleep(30)
print("after")`, { timeoutMs: 300 })
  assert.equal(result.interrupted, 'timeout')
  assert.equal(result.killed, undefined)
  assert.equal(result.output, '')
  assert.ok(result.elapsedMs < 3000)
})

test('a call that completes while the code is being stopped still ends the code with KeyboardInterrupt', async t => {
  const { kernel } = await startKernel(t, untilStopped({ ok: true, value: { held: true } }))
  const result = await kernel.run(`${ARM}r = arm.manipulation.pick()
print("after", r)`, { timeoutMs: 200 })
  assert.equal(result.interrupted, 'timeout')
  assert.equal(result.output, '')
})

test('a session that dies during a call has the call cancelled before the run returns', async t => {
  let aborted = false
  let finished = false
  const dispatch = async (method, params, signal) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: SPECS }
    if (method === 'tool') {
      await new Promise(resolve => {
        const onAbort = () => {
          aborted = true
          setTimeout(resolve, 100)
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      })
      finished = true
      return { ok: true, value: { done: true } }
    }
    throw new Error(`unexpected method ${method}`)
  }
  const { kernel } = await startKernel(t, dispatch)
  const result = await kernel.run(`import os, threading, time
arm = forge.skill("dual-arm")
def die():
  time.sleep(0.2)
  os._exit(7)
threading.Thread(target=die).start()
arm.camera.look()`, { timeoutMs: 5000 })
  assert.equal(result.crashed, 'exit code 7')
  assert.equal(aborted, true)
  assert.equal(finished, true)
})

test('a session that dies while a large reply is being written to it does not take the host down', async t => {
  const large = 'x'.repeat(64 * 1024 * 1024)
  const dispatch = async (method) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: SPECS }
    if (method === 'tool') return { ok: true, value: large }
    throw new Error(`unexpected method ${method}`)
  }
  const { kernel } = await startKernel(t, dispatch)
  const result = await kernel.run(`import os, threading, time
arm = forge.skill("dual-arm")
def die():
  time.sleep(0.05)
  os._exit(9)
threading.Thread(target=die).start()
arm.camera.look()
time.sleep(5)`)
  assert.equal(result.crashed, 'exit code 9')
  const after = await kernel.run('print(1)')
  assert.equal(after.output, '1\n')
})

test('an exit status from SIGSEGV is reported by its signal name', async t => {
  const { kernel } = await startKernel(t)
  const result = await kernel.run('import os\nos._exit(139)', {
    sandbox: { mode: 'read-only', workspaceRoot: '/tmp', confine: async argv => ({ argv }) },
  })
  assert.equal(result.crashed, 'SIGSEGV')
})

test('code that keeps calling tools after a stop is ended with its process', async t => {
  const pick = untilStopped(failed('stopped', undefined, 'the action was stopped'))
  const dispatch = async (method, params, signal) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: SPECS }
    if (method === 'tool') {
      if (params.tool === 'manipulation.pick') return pick(method, params, signal)
      await delay(20)
      return { ok: true, value: { done: true } }
    }
    throw new Error(`unexpected method ${method}`)
  }
  const { kernel } = await startKernel(t, dispatch)
  kernel.killAfterMs = 500
  const result = await kernel.run(`${ARM}try:
  arm.manipulation.pick()
finally:
  while True:
    try:
      arm.camera.look()
    except:
      pass`, { timeoutMs: 200 })
  assert.equal(result.killed, undefined)
})

test('an error raised before the stop is still listed', async t => {
  const { kernel } = await startKernel(t, untilStopped(failed('stopped', undefined, 'the action was stopped')))
  const result = await kernel.run(`${ARM}import threading, time
threading.Thread(target=arm.manipulation.pick).start()
time.sleep(0.1)
1 / 0`, { timeoutMs: 400 })
  assert.equal(result.interrupted, 'timeout')
  assert.equal(result.output, 'Traceback (cell 1):\n  line 5: 1 / 0\nZeroDivisionError: division by zero')
})

test('a call the code stopped waiting for is cancelled when the code ends', async t => {
  let waiting
  const dispatch = (method, params, signal) => {
    if (method === 'tool') waiting = signal
    return untilStopped(failed('stopped', undefined, 'the action was stopped'))(method, params, signal)
  }
  const { kernel } = await startKernel(t, dispatch)
  const result = await kernel.run(`${ARM}import signal
def give_up(number, frame):
  raise TimeoutError
signal.signal(signal.SIGALRM, give_up)
signal.setitimer(signal.ITIMER_REAL, 0.2)
try:
  arm.manipulation.pick()
except TimeoutError:
  print("gave up")`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'gave up\n')
  assert.equal(waiting.aborted, true)
})

test('after a stop, other threads of the code make no further calls', async t => {
  const calls = []
  const stopped = untilStopped(failed('stopped', undefined, 'the action was stopped'))
  const dispatch = (method, params, signal) => {
    if (method === 'tool') calls.push(params.arguments.arm)
    return stopped(method, params, signal)
  }
  const { kernel } = await startKernel(t, dispatch)
  const pool = await kernel.run(`${ARM}from concurrent.futures import ThreadPoolExecutor
with ThreadPoolExecutor(2) as pool:
  for number in range(6):
    pool.submit(arm.motion.move_pose, arm=number, xyz=[0, 0, 0])
print("after")`, { timeoutMs: 300 })
  assert.equal(pool.interrupted, 'timeout')
  assert.equal(pool.killed, undefined)
  assert.equal(pool.output, '')
  assert.deepEqual(calls, [0, 1])
})

test('a stop interrupts the main thread once, whatever its threads wait for, so that its cleanup runs to the end', async t => {
  const pending = untilStopped(failed('stopped', undefined, 'the action was stopped'))
  const { kernel } = await startKernel(t, async (method, params, signal) => {
    if (method === 'start') return { ok: true, value: { call: 'c1' } }
    if (method === 'wait') return pending('tool', params, signal)
    if (method === 'tool' && params.tool === 'camera.look') {
      await delay(30)
      return { ok: true, value: {} }
    }
    return pending(method, params, signal)
  })
  await kernel.run(`${ARM}import threading, time
def work():
  try:
    arm.manipulation.pick()
  except KeyboardInterrupt:
    pass`)
  for (const wait of ['arm.motion.home()', 'time.sleep(30)', 'threads[0].join()', 'arm.start("motion.home").wait()']) {
    const result = await kernel.run(`threads = [threading.Thread(target=work) for _ in range(4)]
for thread in threads:
  thread.start()
try:
  ${wait}
finally:
  for number in range(5):
    time.sleep(0.03)
  for thread in threads:
    thread.join()
  print("cleaned up")`, { timeoutMs: 200 })
    assert.equal(result.interrupted, 'timeout', wait)
    assert.equal(result.output, '', wait)
    assert.ok(result.elapsedMs < 3000, wait)
  }
})

test('waiting for a finished call again raises its error at the new place', async t => {
  const dispatch = async method => {
    if (method === 'tools') return { ok: true, value: SPECS }
    if (method === 'start') return { ok: true, value: { call: 'c1' } }
    if (method === 'wait') return failed('failed', 'GRASP_SLIPPED_OR_EMPTY', 'gripper closed on nothing')
    return { ok: true, value: null }
  }
  const { kernel } = await startKernel(t, dispatch)
  const first = await kernel.run(`${ARM}call = arm.start("manipulation.pick")\ncall.wait()`)
  assert.match(first.output, /^Traceback \(cell 1\):\n {2}line 3: call\.wait\(\)\nToolError: /)
  const second = await kernel.run('\ncall.wait()')
  assert.match(second.output, /^Traceback \(cell 2\):\n {2}line 2: call\.wait\(\)\nToolError: /)
})
