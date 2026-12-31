import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { register } from 'node:module'
import { basename, dirname } from 'node:path'
import { after, test } from 'node:test'

import { ForgeError, newCodeFile } from '../packages/core/lib/index.js'
import { setupCode } from './support/code.mjs'
import { startKernel } from './support/kernel.mjs'

register('../scripts/support/stub-loader.mjs', import.meta.url)
const { registerForgeTools } = await import('../packages/skill/lib/tools.js')
const { cancelCallsWithTurns, endSessionsWithAgents, formatCodeResult } = await import('../packages/skill/lib/code.js')

// The files forge_code saves stay for the model to read; here nobody does.
after(() => rm(dirname(newCodeFile('image', 'png')), { recursive: true }))

const RESULT = { ok: true, output: 'hi\n', images: [], elapsedMs: 5 }
const TOP_VIEW = { name: 'top view', contentType: 'image/jpeg', data: Buffer.from([1, 2, 3, 4]) }
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

/** A DSH attachment store that takes up to `maxImagesPerMessage` images at once and names each after its input. */
function store(maxImagesPerMessage = 20) {
  return {
    imageLimits: { maxImagesPerMessage },
    saveImages: async inputs => {
      if (inputs.length > maxImagesPerMessage) throw new Error('Image batch exceeds the limit.')
      return inputs.map(({ name, mediaType, data }) => ({
        attachmentId: `id-${name}`,
        mediaType,
        bytes: data.length,
        width: 1,
        height: 1,
        name,
      }))
    },
  }
}

/** Register the forge tools over `operations` in a fake DSH with these services and return the forge_code definition. */
function forgeCode(operations, services = { attachments: store() }) {
  const tools = new Map()
  const ctx = {
    tools: { register: tool => { tools.set(tool.name, tool); return () => undefined } },
    get: name => services[name],
  }
  registerForgeTools(ctx, { operations, roots: [] })
  return tools.get('forge_code')
}

const returning = result => ({ codeRun: async () => result })
const context = () => ({ callId: 'c1', agent: { id: 's1' }, signal: new AbortController().signal })

/** What the model gets for a call: its text, then its images. */
async function call(tool, args, exec = context()) {
  const [text, ...images] = tool.output.render(args, await tool.execute(args, exec))
  return { text: text.text, images: images.map(block => [block.type, block.attachment.name]) }
}

test('forge_code runs the code in the session and the working directory of its conversation', async () => {
  const runs = []
  const asked = []
  const operations = { codeRun: async (...args) => { runs.push(args); return RESULT } }
  const workingDirectory = {
    ensure: async (agent, signal) => { asked.push([agent, signal]); return `/work/${agent.id}` },
  }
  const tool = forgeCode(operations, { attachments: store(), workingDirectory })
  const { signal } = new AbortController()
  const agent = { id: 's1' }

  await tool.execute({ code: 'x', reset: true, timeout_ms: 1000 }, { callId: 'c1', agent, signal })
  assert.deepEqual(runs[0], ['s1', 'x', { reset: true, timeoutMs: 1000, signal, cwd: '/work/s1' }])
  assert.deepEqual(asked, [[agent, signal]])

  await tool.execute({ code: 'x' }, { callId: 'c2', signal })
  assert.deepEqual(runs[1], ['default', 'x', { reset: false, timeoutMs: 300000, signal }])

  await forgeCode(operations).execute({ code: 'x' }, { callId: 'c3', agent, signal })
  assert.deepEqual(runs[2], ['s1', 'x', { reset: false, timeoutMs: 300000, signal }])
})

test('the text is what the code printed, and nothing else', () => {
  assert.equal(formatCodeResult(RESULT, 300000), 'hi')
  assert.equal(formatCodeResult({ ...RESULT, ok: false, output: 'hi\nTraceback (cell 1):' }, 300000), 'hi\nTraceback (cell 1):')
  assert.equal(formatCodeResult({ ...RESULT, output: '' }, 300000), '(no output)')
  assert.equal(formatCodeResult({ ...RESULT, output: '\n' }, 300000), '(no output)')
  assert.equal(
    formatCodeResult({ ...RESULT, output: '', stillRunning: ['dual-arm left.move', 'dual-arm right.move'] }, 300000),
    '(no output)\nStill running in the background: dual-arm left.move, dual-arm right.move',
  )
})

test('a stop adds one line, with the time limit when that was the reason', () => {
  const stopped = { ...RESULT, ok: false }
  assert.equal(formatCodeResult({ ...stopped, interrupted: 'timeout' }, 300000), 'hi\nTimeout after 300s. Code stopped.')
  assert.equal(formatCodeResult({ ...stopped, output: '', interrupted: 'timeout' }, 1500), 'Timeout after 1.5s. Code stopped.')
  assert.equal(formatCodeResult({ ...stopped, interrupted: 'aborted' }, 300000), 'hi\nCode stopped by user.')
  assert.equal(formatCodeResult({ ...stopped, output: '', interrupted: 'aborted' }, 300000), 'Code stopped by user.')
})

test('a Python session that is gone adds one line', () => {
  const ended = { ...RESULT, ok: false }
  assert.equal(
    formatCodeResult({ ...ended, crashed: 'SIGSEGV' }, 300000),
    'hi\nPython session crashed (SIGSEGV). All variables are gone.',
  )
  assert.equal(
    formatCodeResult({ ...ended, output: '', crashed: 'exit code 3' }, 300000),
    'Python session crashed (exit code 3). All variables are gone.',
  )
  assert.equal(
    formatCodeResult({ ...ended, interrupted: 'timeout', killed: true }, 300000),
    'hi\nTimeout after 300s. Code stopped.\nPython session killed because the code did not stop within 5s. All variables are gone.',
  )
  assert.equal(
    formatCodeResult({ ...RESULT, crashedEarlier: 'SIGSEGV' }, 300000),
    'Python session crashed earlier (SIGSEGV) and has been restarted. All variables are gone.\nhi',
  )
  assert.equal(
    formatCodeResult({ ...RESULT, output: '', crashedEarlier: 'exit code 3' }, 300000),
    'Python session crashed earlier (exit code 3) and has been restarted. All variables are gone.\n(no output)',
  )
})

test('long output comes as the path of its file and its end', () => {
  const output = `${'x'.repeat(1999)}\n`
  const end = 'x'.repeat(1999)
  assert.equal(
    formatCodeResult({ ...RESULT, output, outputFile: { path: '/tmp/forge-code-x7k2/output-1.txt' } }, 300000),
    `Output too long. Full output saved to: /tmp/forge-code-x7k2/output-1.txt\nLast 2000 characters:\n${end}`,
  )
  assert.equal(
    formatCodeResult({ ...RESULT, output, outputFile: { error: 'ENOSPC: no space left on device, write' } }, 300000),
    `Output too long. The full output could not be saved: ENOSPC: no space left on device, write\nLast 2000 characters:\n${end}`,
  )
})

test('shown images follow the text as image blocks', async () => {
  const images = [TOP_VIEW, { ...TOP_VIEW, name: 'step 1/3' }, { ...TOP_VIEW, name: 'a\\b' }]
  assert.deepEqual(await call(forgeCode(returning({ ...RESULT, images })), { code: 'show(img)' }), {
    text: 'hi',
    // DSH keeps only what follows the last slash of a name.
    images: [['image', 'top view'], ['image', 'step 1-3'], ['image', 'a-b']],
  })
  assert.deepEqual(await call(forgeCode(returning({ ...RESULT, output: '', images: [TOP_VIEW] })), { code: 'show(img)' }), {
    text: '(no output)',
    images: [['image', 'top view']],
  })
})

test('images DSH cannot take at once are saved to files, the last ones are shown', async () => {
  const images = [
    { name: 'step 1/4', contentType: 'image/png', data: PNG },
    { name: 'close to the box', contentType: 'image/jpeg', data: Buffer.from('second') },
    { name: 'step 3/4', contentType: 'image/png', data: PNG },
    { name: 'last', contentType: 'image/webp', data: PNG },
  ]
  const result = await call(
    forgeCode(returning({ ...RESULT, images }), { attachments: store(2) }),
    { code: 'show(img)' },
  )
  assert.deepEqual(result.images, [['image', 'step 3-4'], ['image', 'last']])
  const [printed, heading, first, second, ...rest] = result.text.split('\n')
  assert.deepEqual([printed, heading, rest], ['hi', 'Too many images. The others are saved to:', []])
  assert.match(first, /^\[step 1\/4\]: \/.*\/forge-code-\w{6}\/image-\d+\.png$/)
  assert.match(second, /^\[close to the box\]: \/.*\/forge-code-\w{6}\/image-\d+\.jpg$/)
  assert.deepEqual(await readFile(first.slice('[step 1/4]: '.length)), PNG)
  assert.equal(await readFile(second.slice('[close to the box]: '.length), 'utf8'), 'second')
})

test('the reason is given when images cannot be saved to files; the last ones are still shown', async t => {
  const directory = dirname(newCodeFile('image', 'png'))
  await rm(directory, { recursive: true })
  await writeFile(directory, 'a file where the directory should be')
  t.after(() => rm(directory))
  const images = [TOP_VIEW, { ...TOP_VIEW, name: 'last' }]
  const result = await call(
    forgeCode(returning({ ...RESULT, images }), { attachments: store(1) }),
    { code: 'show(img)' },
  )
  assert.deepEqual(result, {
    text: `hi\nToo many images. The others could not be saved: EEXIST: file already exists, mkdir '${directory}'`,
    images: [['image', 'last']],
  })
})

test('the rest of the result is still returned, with the reason, when DSH does not take the images', async () => {
  const operations = returning({ ...RESULT, images: [TOP_VIEW] })
  assert.deepEqual(await call(forgeCode(operations, {}), { code: 'show(img)' }), {
    text: 'hi\nImages not shown: no attachment store is available',
    images: [],
  })
  const refusing = { ...store(), saveImages: async () => { throw new Error('Image batch exceeds the limit.') } }
  assert.deepEqual(await call(forgeCode(operations, { attachments: refusing }), { code: 'show(img)' }), {
    text: 'hi\nImages not shown: Image batch exceeds the limit.',
    images: [],
  })
})

test('a session that cannot start is a result, not a thrown error', async () => {
  const tool = forgeCode({
    codeRun: async () => { throw new ForgeError('FORGE_CODE_ENV_MISSING', 'no uv or Python interpreter found') },
  })
  const value = await tool.execute({ code: 'print(1)' }, context())
  assert.deepEqual([value.ok, value.code], [false, 'FORGE_CODE_ENV_MISSING'])
  assert.deepEqual(tool.output.render({ code: 'print(1)' }, value), [
    { type: 'text', text: 'FORGE_CODE_ENV_MISSING: no uv or Python interpreter found' },
  ])
})

test('the code is shown on the call card', () => {
  assert.deepEqual(forgeCode(returning(RESULT)).presentCall({ code: 'x = 1' }), {
    card: 'generic',
    kind: 'execute',
    title: 'forge_code',
    rawInput: 'x = 1',
  })
})

test('the description says what is returned', () => {
  const { description } = forgeCode(returning(RESULT))
  assert.ok(description.includes('Returns what the code prints and the images it passes to show(). The value of the last line is not returned, so print what you want to see. An uncaught error stops the code and returns the failing line and the error message.'), description)
  assert.ok(description.includes('within 5 seconds is killed'))
  assert.ok(description.includes('same working directory share one virtual environment'))
})

test('sandbox escalation fields are always registered, but unavailable escalation does not execute code', async () => {
  let ran = false
  const tool = forgeCode({ codeRun: async () => { ran = true; return RESULT } }, { attachments: store() })
  assert.deepEqual(tool.parameters.sandbox_permissions.enum, ['workspace-write', 'danger-full-access'])
  const value = await tool.execute({ code: 'open("x", "w")', sandbox_permissions: 'workspace-write', justification: 'write the requested file' }, context())
  assert.equal(value.code, 'SANDBOX_UNAVAILABLE')
  assert.equal(ran, false)
})

test('an approved escalation uses a temporary session and leaves the original session untouched', async () => {
  const runs = []
  const disposed = []
  let cancelled = false
  const operations = {
    codeRun: async (...args) => { runs.push(args); return RESULT },
    codeDispose: async session => { disposed.push(session) },
    codeCancel: async () => { cancelled = true },
  }
  const services = {
    attachments: store(),
    sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: '/work' }) },
    sandbox: { confine: async argv => ({ argv, denialSignatures: ['Read-only file system'] }) },
  }
  const tool = forgeCode(operations, services)
  const value = await tool.execute({ code: 'open("x", "w")', sandbox_permissions: 'workspace-write', justification: 'write the requested file' }, context())
  assert.equal(value.ok, true)
  assert.equal(runs[0][0], 's1:temporary:c1')
  assert.equal(runs[0][2].sandbox.mode, 'workspace-write')
  assert.deepEqual(disposed, ['s1:temporary:c1'])
  assert.equal(cancelled, false)
})

test('a temporary session is disposed when codeRun throws', async () => {
  const disposed = []
  const tool = forgeCode({
    codeRun: async () => { throw new Error('confine failed') },
    codeDispose: async session => { disposed.push(session) },
  }, {
    attachments: store(),
    sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: '/work' }) },
    sandbox: { confine: async argv => ({ argv }) },
  })
  const value = await tool.execute({ code: 'print(1)', sandbox_permissions: 'workspace-write', justification: 'write the requested file' }, context())
  assert.equal(value.code, 'FORGE_INTERNAL')
  assert.deepEqual(disposed, ['s1:temporary:c1'])
})

test('a stopped temporary session cancels the original session background work', async () => {
  const cancelled = []
  const tool = forgeCode({
    codeRun: async () => ({ ...RESULT, ok: false, interrupted: 'timeout' }),
    codeCancel: async session => { cancelled.push(session) },
    codeDispose: async () => undefined,
  }, {
    attachments: store(),
    sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: '/work' }) },
    sandbox: { confine: async argv => ({ argv }) },
  })
  await tool.execute({ code: 'while True: pass', sandbox_permissions: 'workspace-write', justification: 'write the requested file' }, context())
  assert.deepEqual(cancelled, ['s1'])
})

test('a temporary session does not name calls as running, since its end cancels them', async () => {
  const tool = forgeCode({
    codeRun: async () => ({ ...RESULT, stillRunning: ['dual-arm left.move'] }),
    codeDispose: async () => undefined,
  }, {
    attachments: store(),
    sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: '/work' }) },
    sandbox: { confine: async argv => ({ argv }) },
  })
  const temporary = await tool.execute({ code: 'print(1)', sandbox_permissions: 'workspace-write', justification: 'write the requested file' }, context())
  assert.equal(temporary.text, 'hi')
  const persistent = await tool.execute({ code: 'print(1)' }, context())
  assert.equal(persistent.text, 'hi\nStill running in the background: dual-arm left.move')
})

test('a completed temporary session leaves the original session alone', async () => {
  const cancelled = []
  const tool = forgeCode({
    codeRun: async () => RESULT,
    codeCancel: async session => { cancelled.push(session) },
    codeDispose: async () => undefined,
  }, {
    attachments: store(),
    sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: '/work' }) },
    sandbox: { confine: async argv => ({ argv }) },
  })
  await tool.execute({ code: 'print(1)', sandbox_permissions: 'workspace-write', justification: 'write the requested file' }, context())
  assert.deepEqual(cancelled, [])
})

test('the three sandbox modes reach codeRun with their documented policy', async () => {
  const modes = []
  const tool = forgeCode({ codeRun: async (_session, _code, options) => {
    modes.push([options.sandbox?.mode, options.sandbox?.confine === undefined])
    return RESULT
  } }, {
    attachments: store(),
    sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: '/work' }) },
    sandbox: { confine: async argv => ({ argv }) },
  })
  const run = async sandbox_permissions => tool.execute({ code: 'print(1)', ...(sandbox_permissions === undefined ? {} : { sandbox_permissions, justification: 'use the requested mode' }) }, context())
  await run(undefined)
  await run('workspace-write')
  await run('danger-full-access')
  assert.deepEqual(modes, [['read-only', false], ['workspace-write', false], ['danger-full-access', true]])
})

test('a mounted sandbox provider is not called without a sandbox policy', async () => {
  let confined = false
  let options
  const tool = forgeCode({ codeRun: async (_session, _code, value) => { options = value; return RESULT } }, {
    attachments: store(),
    sandbox: { confine: async argv => { confined = true; return { argv } } },
  })
  await tool.execute({ code: 'print(1)' }, context())
  assert.equal(confined, false)
  assert.equal(options.sandbox, undefined)
})

test('sandbox denial hints match case-insensitively and include os error 30', async () => {
  const services = {
    attachments: store(),
    sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: '/work' }) },
    sandbox: { confine: async argv => ({ argv, denialSignatures: ['READ-ONLY FILE SYSTEM'] }) },
  }
  const tool = forgeCode({ codeRun: async () => ({ ...RESULT, output: 'Read-only file system (os error 30)' }) }, services)
  const value = await tool.execute({ code: 'open("x", "w")' }, context())
  assert.match(value.text, /sandbox: file access denied/)
  assert.ok(value.text.endsWith('[sandbox: send code with sandbox_permissions and justification to ask the user for wider access]'))
})

test('the example in the description runs as written', async t => {
  const example = forgeCode(returning(RESULT)).description.split('\n').filter(line => line.startsWith('  ')).map(line => line.slice(2))
  const calls = []
  const { kernel } = await startKernel(t, async (method, params) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: [{ tool_id: 'motion.move_pose', semantics: 'action' }] }
    if (method === 'wait') return { ok: true, value: { finished: true, outputs: { arm: calls[params.call][2] } } }
    if (method === 'tool' || method === 'start') calls.push([method, params.tool, params.arguments.arm])
    return { ok: true, value: method === 'start' ? { call: calls.length - 1 } : null }
  })
  const result = await kernel.run(example.join('\n'))
  assert.equal(result.ok, true, result.output)
  assert.deepEqual(calls, [
    ['tool', 'motion.move_pose', 'left'],
    ['start', 'motion.move_pose', 'left'],
    ['start', 'motion.move_pose', 'right'],
  ])
  assert.ok(result.output.endsWith("{'arm': 'left'} {'arm': 'right'}\n"), result.output)
})

test('finalizeContent puts text and images back when DSH aborted the call, and leaves other results alone', async () => {
  const tool = forgeCode(returning({ ...RESULT, ok: false, images: [TOP_VIEW], interrupted: 'aborted' }))
  const exec = { ...context(), signal: AbortSignal.abort() }
  const content = tool.output.render({ code: 'x' }, await tool.execute({ code: 'x' }, exec))
  assert.deepEqual(content.map(block => block.text ?? block.attachment.name), ['hi\nCode stopped by user.', 'top view'])

  const aborted = { content: [], error: { message: 'aborted', info: { code: 'ABORTED' } } }
  assert.equal(tool.finalizeContent({ ...exec, agent: { id: 's2' } }, aborted), undefined)
  assert.deepEqual(tool.finalizeContent(exec, aborted), content)

  await tool.execute({ code: 'y' }, { ...exec, callId: 'c2' })
  assert.equal(tool.finalizeContent({ ...exec, callId: 'c2' }, { content: [], isError: false }), undefined)
})

test('a turn that is stopped cancels the calls its conversation left running; a turn that ends by itself does not', () => {
  const listeners = new Map()
  const cancelled = []
  const ctx = {
    on: (name, listener) => {
      listeners.set(name, listener)
      return () => { listeners.delete(name) }
    },
  }

  const stop = cancelCallsWithTurns(ctx, { codeCancel: async session => { cancelled.push(session) } })
  const end = (id, reason) => listeners.get('session/event')({ id }, { type: 'turn/end', data: { turn: 1, reason } })
  listeners.get('session/event')({ id: 's0' }, { type: 'turn/start', data: { turn: 1 } })
  end('s1', { kind: 'completed' })
  end('s2', { kind: 'aborted', reason: { kind: 'user' } })
  assert.deepEqual(cancelled, ['s2'])

  stop()
  assert.equal(listeners.has('session/event'), false)
})

test('ending a conversation ends its Python session', () => {
  const listeners = new Map()
  const disposed = []
  const ctx = {
    on: (name, listener) => {
      listeners.set(name, listener)
      return () => { listeners.delete(name) }
    },
  }

  const stop = endSessionsWithAgents(ctx, { codeDispose: async session => { disposed.push(session) } })
  listeners.get('agent/disposed')({ agent: { id: 's1' } })
  assert.deepEqual(disposed, ['s1'])

  stop()
  assert.equal(listeners.has('agent/disposed'), false)
})

test('the example of the design, from the tool to the gateway', async t => {
  const answer = outputs => ({ status: 'succeeded', outputs })
  const { operations, gateway } = await setupCode(t, {
    'camera.look': {
      semantics: 'query',
      result: answer({ image: { type: 'image', content_type: 'image/png', data: PNG.toString('base64') } }),
    },
    'perception.locate': { semantics: 'query', result: answer({ id: 'obj-1' }) },
    'manipulation.pick': {
      semantics: 'action',
      result: {
        status: 'failed',
        error: {
          code: 'GRASP_SLIPPED_OR_EMPTY',
          message: 'the jaw closed empty after two perception attempts',
          retryable: true,
          details: { measured_opening_m: 0.003, min_empty_opening_m: 0.008, attempts: 2 },
        },
      },
    },
    'manipulation.place': { semantics: 'action' },
  })
  const tool = forgeCode(operations)
  for (const code of ['import math', 'speed = 0.1', 'print(speed)']) await tool.execute({ code }, context())

  const result = await call(tool, {
    code: `arm = forge.skill("forge2-minimal")
view = arm.camera.look(camera="top")
show(view["image"], caption="top view")
target = arm.perception.locate(prompt="乐事薯片")
print("found", target["id"])
r = arm.manipulation.pick(target=target["id"])
if r["held"]:
    arm.manipulation.place(xyz=[0.30, 0.10, 0.02])`,
  })
  assert.equal(result.text, `found obj-1
Traceback (cell 4):
  line 6: r = arm.manipulation.pick(target=target["id"])
ToolError: GRASP_SLIPPED_OR_EMPTY: the jaw closed empty after two perception attempts [retryable] (forge2-minimal manipulation.pick)
details: {"measured_opening_m": 0.003, "min_empty_opening_m": 0.008, "attempts": 2}`)
  assert.deepEqual(result.images, [['image', 'top view']])
  assert.equal(gateway.seen.includes('POST /tools/manipulation.place:invoke'), false)
})

test('an image that was saved to a file can be shown from its path', async t => {
  const { operations } = await setupCode(t, {})
  const tool = forgeCode(operations, { attachments: store(1) })
  const many = await call(tool, {
    code: `import base64
png = Image("image/png", base64.b64decode("${PNG.toString('base64')}"))
for i in range(2):
  show(png, caption=f"step {i + 1}/2")`,
  })
  assert.deepEqual(many.images, [['image', 'step 2-2']])
  const path = many.text.split('[step 1/2]: ')[1]
  const again = await call(tool, { code: `show(${JSON.stringify(path)})` })
  assert.deepEqual(again, { text: '(no output)', images: [['image', basename(path)]] })
})
