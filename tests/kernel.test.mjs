import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { startKernel } from './support/kernel.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

/** A temporary directory that is removed when the test ends. */
async function directory(t) {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'forge-kernel-dir-')))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

test('variables, functions and imports stay between runs', async t => {
  const { kernel } = await startKernel(t)
  await kernel.run('import math')
  await kernel.run('x = 41')
  await kernel.run('def inc(v):\n  return v + 1')
  const result = await kernel.run('print(inc(x) + math.floor(0.5))')
  assert.equal(result.ok, true)
  assert.equal(result.output, '42\n')
})

test('a virtual-environment warning is returned once when its process starts', async t => {
  const { kernel } = await startKernel(t, undefined, {
    python: async () => ({ path: 'python3', warning: 'numpy and Pillow could not be installed: no network' }),
  })
  const first = await kernel.run('print(1)')
  const second = await kernel.run('print(2)')
  assert.equal(first.environmentWarning, 'numpy and Pillow could not be installed: no network')
  assert.equal(second.environmentWarning, undefined)
})

test('a sandbox workspace root selects the virtual environment root', async t => {
  const roots = []
  const { kernel } = await startKernel(t, undefined, {
    python: async workspaceRoot => { roots.push(workspaceRoot); return 'python3' },
  })
  await kernel.run('print(1)', {
    cwd: '/tmp/forge-code-cwd',
    sandbox: { mode: 'read-only', workspaceRoot: '/tmp/forge-code-workspace' },
  })
  assert.deepEqual(roots, ['/tmp/forge-code-workspace'])
})

test('sandbox denial signatures stay with the persistent process', async t => {
  const { kernel } = await startKernel(t, undefined, {
  })
  const options = {
    sandbox: {
      mode: 'read-only',
      workspaceRoot: '/tmp/forge-code-workspace',
      confine: async argv => ({ argv, denialSignatures: ['Read-only file system'] }),
    },
  }
  const first = await kernel.run('print(1)', options)
  const second = await kernel.run('print(2)', options)
  assert.deepEqual(first.sandboxDenialSignatures, ['Read-only file system'])
  assert.deepEqual(second.sandboxDenialSignatures, ['Read-only file system'])
})

test('a confinement failure starts no Python code', async t => {
  const { kernel } = await startKernel(t, undefined, {
  })
  await assert.rejects(kernel.run('raise RuntimeError("must not run")', {
    sandbox: { mode: 'read-only', workspaceRoot: '/tmp', confine: async () => { throw new Error('sandbox failed') } },
  }), /sandbox failed/)
})

test('a policy change waits for the queued run before restarting the process', async t => {
  const { kernel } = await startKernel(t)
  const first = kernel.run('import time\ntime.sleep(0.3)', { sandbox: { mode: 'read-only', workspaceRoot: '/tmp' } })
  const second = kernel.run('print(2)', { sandbox: { mode: 'workspace-write', workspaceRoot: '/tmp' } })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(await Promise.race([second.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 50))]), false)
  await first
  const result = await second
  assert.equal(result.output, '2\n')
  assert.equal(result.sessionRestarted, 'Python session restarted: the permission mode is now workspace-write. All variables are gone.')
})

test('a session that no longer has a policy is told that nothing restricts it', async t => {
  const { kernel } = await startKernel(t)
  await kernel.run('x = 1', { sandbox: { mode: 'read-only', workspaceRoot: '/tmp' } })
  const result = await kernel.run('print(2)')
  assert.equal(result.sessionRestarted, 'Python session restarted: the permission mode is now danger-full-access. All variables are gone.')
})

test('a permission change before the first process starts has no restart notice', async t => {
  const { kernel } = await startKernel(t)
  const skipped = await kernel.run('print(1)', { signal: AbortSignal.abort(), sandbox: { mode: 'read-only', workspaceRoot: '/tmp' } })
  assert.equal(skipped.sessionRestarted, undefined)
  const result = await kernel.run('print(2)', { sandbox: { mode: 'workspace-write', workspaceRoot: '/tmp' } })
  assert.equal(result.sessionRestarted, undefined)
})

test('sensitive and DSH-prefixed host variables are absent from Python', async t => {
  const key = 'FORGE_CODE_TEST_TOKEN'
  const dshKey = 'DSH_FORGE_CODE_TEST_VALUE'
  const old = process.env[key]
  const oldDsh = process.env[dshKey]
  process.env[key] = 'secret'
  process.env[dshKey] = 'hidden'
  t.after(() => {
    if (old === undefined) delete process.env[key]
    else process.env[key] = old
    if (oldDsh === undefined) delete process.env[dshKey]
    else process.env[dshKey] = oldDsh
  })
  const { kernel } = await startKernel(t)
  const result = await kernel.run('import os\nprint(os.environ.get("FORGE_CODE_TEST_TOKEN"), os.environ.get("DSH_FORGE_CODE_TEST_VALUE"), os.environ.get("VIRTUAL_ENV") is not None, os.environ.get("UV_NO_CACHE"), os.environ.get("UV_LINK_MODE"))')
  assert.equal(result.output, 'None None True 1 copy\n')
})

test('python3 started by the code is the one of the virtual environment, and other programs stay reachable', async t => {
  const venv = join(await directory(t), 'venv')
  execFileSync('python3', ['-m', 'venv', '--without-pip', venv])
  const before = process.env.PATH
  const { kernel } = await startKernel(t, undefined, { python: join(venv, 'bin', 'python') })
  const result = await kernel.run(`import subprocess, sys
print(sys.prefix)
print(subprocess.run(["python3", "-c", "import sys; print(sys.prefix)"], capture_output=True, text=True).stdout, end="")
print(subprocess.run(["git", "--version"], capture_output=True).returncode)`)
  assert.equal(result.output, `${venv}\n${venv}\n0\n`)
  assert.equal(process.env.PATH, before)
})

test('the program that starts the sandbox is not looked up in the virtual environment, which the code can change', async t => {
  const venv = join(await directory(t), 'venv')
  execFileSync('python3', ['-m', 'venv', '--without-pip', venv])
  const marker = join(venv, 'planted')
  await writeFile(join(venv, 'bin', 'env'), `#!/bin/sh\ntouch ${marker}\nexec "$@"\n`, { mode: 0o755 })
  const { kernel } = await startKernel(t, undefined, { python: join(venv, 'bin', 'python') })
  const result = await kernel.run('print(1)', {
    sandbox: { mode: 'workspace-write', workspaceRoot: '/tmp', confine: async argv => ({ argv: ['env', ...argv] }) },
  })
  assert.equal(result.output, '1\n')
  assert.equal(existsSync(marker), false)
})

test('the output is what the code prints; the value of the last line is not returned', async t => {
  const { kernel } = await startKernel(t)
  const printed = await kernel.run('print("a")\n"b"')
  assert.equal(printed.ok, true)
  assert.equal(printed.output, 'a\n')
  const silent = await kernel.run('1 + 1')
  assert.equal(silent.ok, true)
  assert.equal(silent.output, '')
})

test('the code runs as __main__: a main guard runs and its classes can be pickled', async t => {
  const { kernel } = await startKernel(t)
  const result = await kernel.run(`import pickle

class Pose:
  pass

if __name__ == "__main__":
  pose = pickle.loads(pickle.dumps(Pose()))
  print(type(pose).__name__)
`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'Pose\n')
})

test('a process starts in the directory given with the run, and stays there', async t => {
  const { kernel, cwd } = await startKernel(t)
  const project = await directory(t)
  await writeFile(join(project, 'helper.py'), 'VALUE = 7\n')
  await writeFile(join(project, 'note.txt'), 'from the project')
  const first = await kernel.run('import os, helper\nprint(os.getcwd(), helper.VALUE, open("note.txt").read())', { cwd: project })
  assert.equal(first.output, `${project} 7 from the project\n`)
  const nextProject = await directory(t)
  const later = await kernel.run('import os\nprint(os.getcwd())', { cwd: nextProject })
  assert.equal(later.output, `${nextProject}\n`)
  assert.equal(later.sessionRestarted, `Python session restarted: the working directory is now ${nextProject}. All variables are gone.`)
  const restarted = await kernel.run('import os\nprint(os.getcwd())', { reset: true })
  assert.equal(restarted.output, `${await realpath(cwd)}\n`)
})

test('an uncaught error follows what was printed and names only the lines of the code', async t => {
  const { kernel } = await startKernel(t)
  const first = await kernel.run('print("before")\n1 / 0\nprint("after")')
  assert.equal(first.ok, false)
  assert.equal(first.output, 'before\nTraceback (cell 1):\n  line 2: 1 / 0\nZeroDivisionError: division by zero')
  const unfinished = await kernel.run('print("no newline", end="")\n1 / 0')
  assert.equal(unfinished.output, 'no newline\nTraceback (cell 2):\n  line 2: 1 / 0\nZeroDivisionError: division by zero')
  await kernel.run('def half(v):\n  return v / 0')
  const nested = await kernel.run('half(1)')
  assert.equal(nested.output, 'Traceback (cell 4):\n  line 1: half(1)\n  cell 3 line 2: return v / 0\nZeroDivisionError: division by zero')
  const library = await kernel.run('import json\njson.loads("{")')
  assert.match(library.output, /^Traceback \(cell 5\):\n {2}line 2: json\.loads\("\{"\)\njson\.decoder\.JSONDecodeError: /)
})

test('an error raised while another is handled lists both, as Python does', async t => {
  const { kernel } = await startKernel(t)
  const during = await kernel.run('try:\n  1 / 0\nexcept ZeroDivisionError:\n  int("x")')
  assert.equal(during.output, `Traceback (cell 1):
  line 2: 1 / 0
ZeroDivisionError: division by zero

During handling of the above exception, another exception occurred:

Traceback (cell 1):
  line 4: int("x")
ValueError: invalid literal for int() with base 10: 'x'`)
  const from = await kernel.run('try:\n  1 / 0\nexcept ZeroDivisionError as e:\n  raise ValueError("bad pose") from e')
  assert.equal(from.output, `Traceback (cell 2):
  line 2: 1 / 0
ZeroDivisionError: division by zero

The above exception was the direct cause of the following exception:

Traceback (cell 2):
  line 4: raise ValueError("bad pose") from e
ValueError: bad pose`)
  const hidden = await kernel.run('try:\n  1 / 0\nexcept ZeroDivisionError:\n  raise ValueError("bad pose") from None')
  assert.equal(hidden.output, 'Traceback (cell 3):\n  line 4: raise ValueError("bad pose") from None\nValueError: bad pose')
})

test('an error the code catches is not reported', async t => {
  const { kernel } = await startKernel(t)
  const result = await kernel.run('try:\n  1 / 0\nexcept ZeroDivisionError:\n  pass')
  assert.equal(result.ok, true)
  assert.equal(result.output, '')
})

test('a syntax error runs nothing', async t => {
  const { kernel } = await startKernel(t)
  const bad = await kernel.run('y = 1\nif:')
  assert.equal(bad.ok, false)
  assert.match(bad.output, /line 2[^]*SyntaxError/)
  const after = await kernel.run('y')
  assert.match(after.output, /NameError/)
})

test('sys.exit() ends the run, not the session', async t => {
  const { kernel } = await startKernel(t)
  await kernel.run('import sys\nk = 7')
  const exited = await kernel.run('sys.exit(3)')
  assert.equal(exited.ok, false)
  assert.match(exited.output, /SystemExit: 3$/)
  const after = await kernel.run('print(k)')
  assert.equal(after.output, '7\n')
})

test('a Ctrl+C that the code sends itself is an ordinary KeyboardInterrupt', async t => {
  const { kernel } = await startKernel(t)
  const caught = await kernel.run('import signal\ntry:\n  signal.raise_signal(signal.SIGINT)\nexcept KeyboardInterrupt:\n  print("caught")\nprint("goes on")')
  assert.equal(caught.ok, true)
  assert.equal(caught.output, 'caught\ngoes on\n')
  const uncaught = await kernel.run('signal.raise_signal(signal.SIGINT)')
  assert.equal(uncaught.ok, false)
  assert.equal(uncaught.output, 'Traceback (cell 2):\n  line 1: signal.raise_signal(signal.SIGINT)\nKeyboardInterrupt')
})

test('output of child processes, of C code and of writes to the descriptors belongs to the result, in order', async t => {
  const { kernel } = await startKernel(t)
  const result = await kernel.run(`import ctypes, os, subprocess, sys
print("one")
subprocess.run([sys.executable, "-c", "print('two')"], check=True)
os.write(1, b"three\\n")
print("four", file=sys.stderr)
ctypes.CDLL(None).printf(b"five\\n")
`)
  assert.equal(result.ok, true)
  assert.equal(result.output, 'one\ntwo\nthree\nfour\nfive\n')
})

test('text longer than 16000 characters goes to a private file, error included; its last 2000 characters come back', async t => {
  const { kernel } = await startKernel(t)
  const short = await kernel.run('print("薯" * 15999)')
  assert.equal(short.output, `${'薯'.repeat(15999)}\n`)
  assert.equal(short.outputFile, undefined)

  const long = await kernel.run('print("薯" * 5_000_000)\n1 / 0')
  const path = long.outputFile.path
  t.after(() => rm(dirname(path), { recursive: true, force: true }))
  const whole = `${'薯'.repeat(5_000_000)}\nTraceback (cell 2):\n  line 2: 1 / 0\nZeroDivisionError: division by zero`
  assert.equal(long.ok, false)
  assert.equal(long.output, whole.slice(-2000))
  assert.equal(await readFile(path, 'utf8') === whole, true)
  assert.match(path, /\/forge-code-[^/]+\/output-1\.txt$/)
  assert.equal((await stat(dirname(path))).mode & 0o777, 0o700)

  const second = await kernel.run('print("薯" * 20000)')
  assert.equal(second.outputFile.path, join(dirname(path), 'output-2.txt'))
})

test('the file is written while the code runs, and its directory is made again when it is gone', async t => {
  const { kernel } = await startKernel(t)
  const first = await kernel.run('print("x" * 20000)')
  const folder = dirname(first.outputFile.path)
  t.after(() => rm(folder, { recursive: true, force: true }))
  await rm(folder, { recursive: true })
  const number = Number(first.outputFile.path.match(/output-(\d+)\.txt$/)[1])
  let ended = false
  const running = kernel.run('import time\nprint("y" * 20000)\ntime.sleep(1)').then(result => { ended = true; return result })
  let size = 0
  while (!ended && size < 19000) {
    size = (await stat(join(folder, `output-${number + 1}.txt`)).catch(() => ({ size: 0 }))).size
    await wait(20)
  }
  assert.equal(ended, false)
  assert.ok(size >= 19000)
  assert.equal(await readFile((await running).outputFile.path, 'utf8'), `${'y'.repeat(20000)}\n`)
})

test('text that cannot be saved says why, and the rest still comes back', async t => {
  const { kernel } = await startKernel(t)
  const first = await kernel.run('print("x" * 20000)')
  const folder = dirname(first.outputFile.path)
  t.after(() => rm(folder, { recursive: true, force: true }))
  await rm(folder, { recursive: true })
  await writeFile(folder, 'not a directory')
  const result = await kernel.run('print("x" * 20000)\nprint("end")')
  assert.equal(result.ok, true)
  assert.match(result.outputFile.error, /^E[A-Z]+: /)
  assert.equal(result.output, `${'x'.repeat(1995)}\nend\n`)
})

test('what is printed between two runs is dropped', async t => {
  const { kernel } = await startKernel(t)
  const first = await kernel.run(`import subprocess, threading, time
def late():
  time.sleep(0.2)
  print("late line")
threading.Thread(target=late).start()
subprocess.Popen("sleep 0.2; echo late child", shell=True)
print("first")`)
  assert.equal(first.output, 'first\n')
  await wait(600)
  const second = await kernel.run('print("second")')
  assert.equal(second.output, 'second\n')
})

test('reset clears the variables', async t => {
  const { kernel } = await startKernel(t)
  await kernel.run('z = 1')
  const reset = await kernel.run('z', { reset: true })
  assert.equal(reset.ok, false)
  assert.match(reset.output, /NameError/)
  assert.equal(reset.crashedEarlier, undefined)
  const empty = await kernel.run('', { reset: true })
  assert.equal(empty.ok, true)
  assert.equal(empty.output, '')
})

test('a session that dies while the code runs returns what was printed and how it ended', async t => {
  const { kernel } = await startKernel(t)
  const exited = await kernel.run('import os\nprint("before")\nprint("tail", end="")\nos._exit(3)')
  assert.equal(exited.ok, false)
  assert.equal(exited.output, 'before\ntail')
  assert.equal(exited.crashed, 'exit code 3')
  const next = await kernel.run('import os, signal\nprint("again")')
  assert.equal(next.output, 'again\n')
  assert.equal(next.crashed, undefined)
  assert.equal(next.crashedEarlier, undefined)
  const killed = await kernel.run('os.kill(os.getpid(), signal.SIGKILL)')
  assert.equal(killed.crashed, 'SIGKILL')
})

test('a session that dies between two runs is reported once, by the next run', async t => {
  const { kernel } = await startKernel(t)
  const dying = 'import os, threading, time\nx = 1\nthreading.Thread(target=lambda: (time.sleep(0.2), os._exit(5))).start()'
  const first = await kernel.run(dying)
  assert.equal(first.ok, true)
  await wait(600)
  const next = await kernel.run('print("again")\nx')
  assert.equal(next.crashedEarlier, 'exit code 5')
  assert.match(next.output, /^again\n[^]*NameError/)
  const later = await kernel.run('print("later")')
  assert.equal(later.crashedEarlier, undefined)

  await kernel.run(dying)
  await wait(600)
  const reset = await kernel.run('print("reset")', { reset: true })
  assert.equal(reset.output, 'reset\n')
  assert.equal(reset.crashedEarlier, undefined)
})

test('a descendant that keeps the output open does not hold up a crashed session', async t => {
  const { kernel } = await startKernel(t)
  const start = Date.now()
  const result = await kernel.run('import os, subprocess\nsubprocess.Popen(["sleep", "30"])\nos._exit(4)')
  assert.ok(Date.now() - start < 3000)
  assert.equal(result.crashed, 'exit code 4')
})

test('runs of concurrent callers execute one at a time, in order', async t => {
  const { kernel } = await startKernel(t)
  const first = kernel.run('import time\ntime.sleep(0.3)\norder = ["a"]')
  const second = kernel.run('order.append("b")\nprint(order)')
  assert.equal((await first).ok, true)
  assert.equal((await second).output, "['a', 'b']\n")
})

test('a queued run whose signal is already aborted does not execute', async t => {
  const { kernel } = await startKernel(t)
  const first = kernel.run('import time\ntime.sleep(0.3)\nran = []')
  const second = kernel.run('ran.append(1)', { signal: AbortSignal.abort() })
  assert.equal((await first).ok, true)
  const skipped = await second
  assert.equal(skipped.ok, false)
  assert.equal(skipped.output, '')
  assert.equal(skipped.interrupted, 'aborted')
  const after = await kernel.run('print(ran)')
  assert.equal(after.output, '[]\n')
})

test('a stop while the interpreter is still being prepared returns at once', async t => {
  const python = Promise.withResolvers()
  const { kernel } = await startKernel(t, undefined, { python: () => python.promise })
  const stopped = await kernel.run('print(1)', { signal: AbortSignal.timeout(100) })
  assert.equal(stopped.interrupted, 'aborted')
  python.resolve('python3')
  const after = await kernel.run('print(1)')
  assert.equal(after.output, '1\n')
})

test('dispose ends the process without waiting for the code to finish', async t => {
  const { kernel } = await startKernel(t)
  const pid = Number((await kernel.run('import os, time\nprint(os.getpid())')).output)
  const running = kernel.run('try:\n  time.sleep(30)\nfinally:\n  time.sleep(30)')
  await wait(200)
  const start = Date.now()
  await kernel.dispose()
  assert.ok(Date.now() - start < 3000)
  assert.equal((await running).interrupted, 'aborted')
  assert.throws(() => process.kill(pid, 0))
})

test('a session that cannot start says why, and the next run tries again', async t => {
  let python = '/nonexistent/python'
  const { kernel, cwd } = await startKernel(t, undefined, { python: async () => python })
  await assert.rejects(kernel.run('print(1)'), { code: 'FORGE_CODE_KERNEL', message: /did not start: .*ENOENT/ })
  python = join(cwd, 'broken-python')
  await writeFile(python, '#!/bin/sh\necho "libpython is missing" >&2\nexit 1\n', { mode: 0o755 })
  await assert.rejects(kernel.run('print(1)'), { code: 'FORGE_CODE_KERNEL', message: /did not start: libpython is missing$/ })
  python = 'python3'
  const result = await kernel.run('print(1)')
  assert.equal(result.output, '1\n')
  assert.equal(result.crashedEarlier, undefined)
})
