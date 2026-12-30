import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import { startKernel } from './support/kernel.mjs'

const bwrapProbe = spawnSync('bwrap', ['--ro-bind', '/', '/', 'true'], { encoding: 'utf8' })
const bwrapAvailable = bwrapProbe.error === undefined && bwrapProbe.status === 0
const bwrapOptions = bwrapAvailable ? {} : { skip: process.env.CI === 'true' ? false : 'bubblewrap is unavailable in this environment' }

function confinedCommand(argv, workspaceRoot, writable) {
  return {
    argv: [
      'bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent',
      ...(writable ? ['--tmpfs', '/tmp', '--bind', workspaceRoot, workspaceRoot] : []),
      ...argv,
    ],
    denialSignatures: ['Read-only file system'],
  }
}

async function sandboxKernel(t, mode = 'read-only', dispatch = async () => ({ ok: true, value: null })) {
  const workspaceRoot = await mkdtemp(join(process.cwd(), 'forge-bwrap-'))
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }))
  const { kernel } = await startKernel(t, dispatch, { cwd: workspaceRoot })
  const confine = async argv => confinedCommand(argv, workspaceRoot, mode === 'workspace-write')
  return { kernel, workspaceRoot, sandbox: { mode, workspaceRoot, confine } }
}

test('bubblewrap is usable', bwrapOptions, () => {
  assert.equal(bwrapAvailable, true, bwrapProbe.stderr || bwrapProbe.error?.message)
})

test('a read-only bubblewrap session preserves reads and rejects writes', bwrapOptions, async t => {
  const workspaceRoot = await mkdtemp(join(process.cwd(), 'forge-bwrap-'))
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }))
  const { kernel } = await startKernel(t, undefined, { cwd: workspaceRoot })
  const confine = async argv => confinedCommand(argv, workspaceRoot, false)
  const readable = await kernel.run('print(open("/etc/hostname").read().strip() != "")', {
    sandbox: { mode: 'read-only', workspaceRoot, confine },
  })
  assert.equal(readable.ok, true)
  assert.equal(readable.output, 'True\n')
  const denied = await kernel.run('open("blocked-by-sandbox", "w")', {
    sandbox: { mode: 'read-only', workspaceRoot, confine },
  })
  assert.equal(denied.ok, false)
  assert.match(denied.output, /Read-only file system|Permission denied|Errno 30|Errno 13/)
  const tmpDenied = await kernel.run('open("/tmp/blocked-by-sandbox", "w")', {
    sandbox: { mode: 'read-only', workspaceRoot, confine },
  })
  assert.equal(tmpDenied.ok, false)
})

test('workspace-write bubblewrap has a writable workspace and temporary directory', bwrapOptions, async t => {
  const { kernel, sandbox } = await sandboxKernel(t, 'workspace-write')
  const result = await kernel.run('open("workspace-file", "w").close()\nopen("/tmp/sandbox-file", "w").close()\ntry:\n  open("/etc/forge-code-sandbox", "w")\nexcept OSError:\n  print("outside denied")\nprint("written")', { sandbox })
  assert.equal(result.output, 'outside denied\nwritten\n')
})

test('bubblewrap keeps variables and the child while stopping subprocess.run', bwrapOptions, async t => {
  const { kernel, sandbox } = await sandboxKernel(t, 'workspace-write')
  const stopped = await kernel.run('import subprocess, time\nvalue = 41\nchild = subprocess.Popen(["sleep", "2"])\nsubprocess.run(["sleep", "1"])', { timeoutMs: 100, sandbox })
  assert.equal(stopped.interrupted, 'timeout')
  const next = await kernel.run('print(value, child.poll() is None)', { sandbox })
  assert.equal(next.output, '41 True\n')
})

test('bubblewrap reports a confined SIGSEGV by name', bwrapOptions, async t => {
  const { kernel, sandbox } = await sandboxKernel(t, 'read-only')
  const result = await kernel.run('import os\nos._exit(139)', { sandbox })
  assert.equal(result.crashed, 'SIGSEGV')
})

test('bubblewrap kills the child process with the kernel', bwrapOptions, async t => {
  const { kernel, workspaceRoot, sandbox } = await sandboxKernel(t, 'workspace-write')
  kernel.killAfterMs = 500
  const result = await kernel.run('import subprocess\nchild = subprocess.Popen(["sleep", "30"])\nopen("child.pid", "w").write(str(child.pid))\nsum(range(10**12))', { timeoutMs: 100, sandbox })
  assert.equal(result.killed, true)
  const pid = Number(await readFile(join(workspaceRoot, 'child.pid'), 'utf8'))
  assert.throws(() => process.kill(pid, 0))
})

test('bubblewrap stops while waiting for a tool', bwrapOptions, async t => {
  let aborted = false
  const dispatch = async (_method, _params, signal) => {
    await new Promise(resolve => signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true }))
    return { ok: false, error: { kind: 'stopped', message: 'stopped' } }
  }
  const { kernel, sandbox } = await sandboxKernel(t, 'read-only', dispatch)
  const result = await kernel.run('forge.skills()', { timeoutMs: 100, sandbox })
  assert.equal(result.interrupted, 'timeout')
  assert.equal(aborted, true)
})
