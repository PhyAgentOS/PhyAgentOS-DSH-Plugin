import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import { startKernel } from './support/kernel.mjs'

const ARM = 'arm = forge.skill("dual-arm")\n'

function host() {
  const calls = []
  const dispatch = async (method, params) => {
    if (method === 'skills') return { ok: true, value: ['dual-arm'] }
    if (method === 'tools') return { ok: true, value: [{ tool_id: 'camera.look', semantics: 'query' }] }
    if (method === 'tool') {
      calls.push(params.tool)
      return { ok: true, value: { done: true } }
    }
    return { ok: true, value: null }
  }
  return { calls, dispatch }
}

async function oldThreadCannotCall(t, body, prepare) {
  const { calls, dispatch } = host()
  const { kernel, cwd } = await startKernel(t, dispatch)
  await prepare?.(cwd)
  const stopped = await kernel.run(`${ARM}import time, threading, asyncio\n${body}`, { timeoutMs: 100 })
  assert.equal(stopped.interrupted, 'timeout')
  const next = await kernel.run('import time\ntime.sleep(0.8)\nprint("next")')
  assert.equal(next.output, 'next\n')
  assert.deepEqual(calls, [])
}

test('threads stopped before a later tool call stay silent and cannot call tools', async t => {
  await oldThreadCannotCall(t, 'threading.Thread(target=lambda: (time.sleep(0.25), arm.camera.look())).start()\ntime.sleep(30)')
})

test('a stopped bare-except loop cannot retry a tool', async t => {
  await oldThreadCannotCall(t, `def work():
  while True:
    try:
      time.sleep(0.4)
      arm.camera.look()
    except:
      pass
threading.Thread(target=work).start()
time.sleep(30)`)
})

test('a stopped Timer and its replacement cannot call tools', async t => {
  await oldThreadCannotCall(t, `def later():
  threading.Timer(0.4, later).start()
  arm.camera.look()
threading.Timer(0.4, later).start()
time.sleep(30)`)
})

test('a stopped thread pool cannot run queued tool calls', async t => {
  await oldThreadCannotCall(t, `from concurrent.futures import ThreadPoolExecutor
pool = ThreadPoolExecutor(1)
for _ in range(4):
  pool.submit(lambda: (time.sleep(0.2), arm.camera.look()))
time.sleep(30)`)
})

test('a stopped asyncio loop thread cannot call tools', async t => {
  await oldThreadCannotCall(t, `async def later():
  await asyncio.sleep(0.25)
  arm.camera.look()
threading.Thread(target=lambda: asyncio.run(later())).start()
time.sleep(30)`)
})

test('a stopped thread started by an imported module cannot call tools', async t => {
  await oldThreadCannotCall(t, 'import delayed_thread\ntime.sleep(30)', async cwd => {
    await writeFile(join(cwd, 'delayed_thread.py'), `import threading, time
from __main__ import forge
def later():
  time.sleep(0.25)
  forge.skill("dual-arm").camera.look()
threading.Thread(target=later).start()
`)
  })
})

test('a stopped thread started by exec cannot call tools', async t => {
  await oldThreadCannotCall(t, 'exec("threading.Thread(target=lambda: (time.sleep(0.25), arm.camera.look())).start()")\ntime.sleep(30)')
})

test('new threads can call tools after a stop', async t => {
  const { calls, dispatch } = host()
  const { kernel } = await startKernel(t, dispatch)
  const stopped = await kernel.run('import time\ntime.sleep(30)', { timeoutMs: 100 })
  assert.equal(stopped.interrupted, 'timeout')
  const next = await kernel.run(`${ARM}import threading
thread = threading.Thread(target=arm.camera.look)
thread.start()
thread.join()
print("new")`)
  assert.equal(next.output, 'new\n')
  assert.deepEqual(calls, ['camera.look'])
})

test('codeCancel stops threads left after code returned', async t => {
  const { calls, dispatch } = host()
  const { kernel } = await startKernel(t, dispatch)
  const returned = await kernel.run(`${ARM}import threading, time
def later():
  time.sleep(0.3)
  arm.camera.look()
threading.Thread(target=later).start()`)
  assert.equal(returned.ok, true)
  kernel.stopBackground()
  const next = await kernel.run('import time\ntime.sleep(0.7)\nprint("clean")')
  assert.equal(next.output, 'clean\n')
  assert.deepEqual(calls, [])
})

test('threads left by a run without a stop can call tools in the next run', async t => {
  const { calls, dispatch } = host()
  const { kernel } = await startKernel(t, dispatch)
  await kernel.run(`${ARM}import threading, time
def later():
  time.sleep(0.5)
  arm.camera.look()
threading.Thread(target=later).start()`)
  const next = await kernel.run('import time\ntime.sleep(0.8)\nprint("old")')
  assert.equal(next.output, 'old\n')
  assert.deepEqual(calls, ['camera.look'])
})

test('an old thread exception is not printed in the next result', async t => {
  const { kernel } = await startKernel(t)
  await kernel.run('import time, threading\nthreading.Thread(target=lambda: (time.sleep(0.2), (_ for _ in ()).throw(RuntimeError("late")))).start()\ntime.sleep(30)', { timeoutMs: 100 })
  const next = await kernel.run('import time\ntime.sleep(0.35)\nprint("clean")')
  assert.equal(next.output, 'clean\n')
  assert.equal(next.output.includes('Exception in thread'), false)
})

test('a thread pool created before stop reports the prescribed rejection', async t => {
  const { dispatch } = host()
  const { kernel } = await startKernel(t, dispatch)
  const stopped = await kernel.run(`${ARM}import time
from concurrent.futures import ThreadPoolExecutor
pool = ThreadPoolExecutor(1)
pool.submit(lambda: None).result()
time.sleep(30)`, { timeoutMs: 100 })
  assert.equal(stopped.interrupted, 'timeout')
  const next = await kernel.run(`try:
  pool.submit(arm.camera.look).result()
except RuntimeError as error:
  print(str(error))`)
  assert.match(next.output, /this thread was started before the code was stopped and cannot call tools; start a new thread or pool/)
})

test('a stopped Popen child remains alive', async t => {
  const { kernel } = await startKernel(t)
  const stopped = await kernel.run('import subprocess, time\nchild = subprocess.Popen(["sleep", "2"])\ntime.sleep(30)', { timeoutMs: 100 })
  assert.equal(stopped.interrupted, 'timeout')
  const next = await kernel.run('print(child.poll() is None)')
  assert.equal(next.output, 'True\n')
})
