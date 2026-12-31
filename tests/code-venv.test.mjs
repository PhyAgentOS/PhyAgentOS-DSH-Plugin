import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ensureCodeVenv, ForgeOperations } from '../packages/core/lib/index.js'

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'forge-code-venv-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspaceRoot = join(root, 'workspace')
  return { root, workspaceRoot, venvDir: join(workspaceRoot, '.forge-code', 'venv') }
}

/**
 * Fake exec runner that answers `--version` probes and simulates creating a
 * virtual environment by writing `<dir>/bin/python` after a short delay.
 */
function runner({ uv = true, python = true, fail = false, uvFails = false, installFails = false, pythonVersion = 'Python 3.12.3' } = {}) {
  const calls = []
  const optionsSeen = []
  const exec = async (file, args) => {
    calls.push([file, ...args])
    if (args[0] === '--version') {
      if (file === 'uv') {
        if (!uv) throw new Error('ENOENT: uv not found')
        return { stdout: 'uv 0.12.0\n' }
      }
      if (!python) throw new Error(`ENOENT: ${file} not found`)
      return { stdout: `${pythonVersion}\n` }
    }
    if (args[0] === 'pip' || args[1] === 'pip') {
      if (installFails) {
        const error = new Error('failed to install libraries')
        error.stderr = 'error: no network\n'
        throw error
      }
      return { stdout: '' }
    }
    const venvDir = args.at(-1)
    if ((args[0] === 'venv' || args[1] === 'venv') && existsSync(venvDir)) throw new Error('directory is not empty')
    await mkdir(join(venvDir, 'bin'), { recursive: true })
    await writeFile(join(venvDir, 'bin', 'python'), '#!/bin/sh\necho "Python 3.12.3"\n', { mode: 0o755 })
    await new Promise(resolve => setTimeout(resolve, 50))
    if (fail || (uvFails && file === 'uv')) {
      const error = new Error('failed to create virtual environment')
      error.stderr = 'error: no network\n'
      throw error
    }
    return { stdout: '' }
  }
  return { calls, optionsSeen, exec: async (file, args, options) => {
    optionsSeen.push({ file, args, options })
    return exec(file, args)
  } }
}

function created(calls) {
  return calls.filter(call => call.includes('venv'))
}

test('with uv the environment is Python 3.12 and has pip', async t => {
  const { workspaceRoot, venvDir } = await workspace(t)
  const { exec, calls, optionsSeen } = runner()

  const python = await ensureCodeVenv({ workspaceRoot, exec })

  assert.equal(python.python, join(venvDir, 'bin', 'python'))
  assert.deepEqual(calls.at(-1), ['uv', 'pip', 'install', '--python', join(venvDir, 'bin', 'python'), 'numpy', 'Pillow'])
  assert.equal(optionsSeen.at(-1).options.env.UV_NO_CACHE, undefined)
  assert.equal(optionsSeen.at(-1).options.env.UV_LINK_MODE, 'copy')
  assert.equal(await readFile(join(workspaceRoot, '.forge-code', '.gitignore'), 'utf8'), '*')
})

test('without uv the first Python that answers creates it', async t => {
  const { workspaceRoot, venvDir } = await workspace(t)
  const { exec, calls } = runner({ uv: false })

  const python = await ensureCodeVenv({ workspaceRoot, exec })

  assert.equal(python.python, join(venvDir, 'bin', 'python'))
  assert.deepEqual(calls.at(-1), [join(venvDir, 'bin', 'python'), '-m', 'pip', 'install', 'numpy', 'Pillow'])
})

test('without uv the Python named by DSH_FORGE_PYTHON creates the environment of a session', async t => {
  const { root } = await workspace(t)
  const log = join(root, 'used.log')
  const chosen = join(root, 'chosen-python')
  // Creates a directory that only looks like an environment, so that nothing is downloaded.
  await writeFile(chosen, `#!/bin/sh
echo "$*" >> "${log}"
[ "$1" = --version ] && { echo "Python 3.12.3"; exit 0; }
mkdir -p "$3/bin" && printf '#!/bin/sh\\n[ "$2" = pip ] && exit 0\\nexec python3 "$@"\\n' > "$3/bin/python" && chmod +x "$3/bin/python"
`, { mode: 0o755 })
  const before = { PATH: process.env.PATH, DSH_FORGE_PYTHON: process.env.DSH_FORGE_PYTHON }
  t.after(() => {
    process.env.PATH = before.PATH
    if (before.DSH_FORGE_PYTHON === undefined) delete process.env.DSH_FORGE_PYTHON
    else process.env.DSH_FORGE_PYTHON = before.DSH_FORGE_PYTHON
  })
  process.env.PATH = '/usr/bin:/bin'
  process.env.DSH_FORGE_PYTHON = chosen
  const operations = new ForgeOperations({ home: join(root, 'home') })
  t.after(() => operations.codeDispose())

  const result = await operations.codeRun('s', 'import os\nprint(os.environ.get("DSH_FORGE_PYTHON"))', { cwd: join(root, 'workspace') })

  assert.match(await readFile(log, 'utf8'), /-m venv .*\.forge-code\/venv/)
  assert.equal(result.output, 'None\n')
})

test('a retry gets the filtered variables, the first preinstall all of them', async t => {
  const { workspaceRoot } = await workspace(t)
  const env = { PATH: process.env.PATH, UV_INDEX_PRIVATE_PASSWORD: 'secret' }
  const retryEnv = { PATH: process.env.PATH }
  const first = runner({ installFails: true })
  await ensureCodeVenv({ workspaceRoot, env, retryEnv, exec: first.exec })
  assert.equal(first.optionsSeen.at(-1).options.env.UV_INDEX_PRIVATE_PASSWORD, 'secret')
  const second = runner()
  await ensureCodeVenv({ workspaceRoot, env, retryEnv, exec: second.exec })
  assert.ok(second.calls.at(-1).includes('numpy'))
  assert.equal('UV_INDEX_PRIVATE_PASSWORD' in second.optionsSeen.at(-1).options.env, false)
})

test('when uv cannot create it, the venv module of a Python does', async t => {
  const { workspaceRoot, venvDir } = await workspace(t)
  const { exec, calls } = runner({ uvFails: true })

  const python = await ensureCodeVenv({ workspaceRoot, exec })

  assert.deepEqual(created(calls).map(call => call[0]), ['uv', 'python3.12'])
  assert.equal(python.python, join(venvDir, 'bin', 'python'))
  assert.equal(existsSync(python.python), true)
})

test('an existing environment is used as it is', async t => {
  const { workspaceRoot } = await workspace(t)
  const { exec, calls } = runner()

  const first = await ensureCodeVenv({ workspaceRoot, exec })
  const count = calls.length
  const second = await ensureCodeVenv({ workspaceRoot, exec })

  assert.deepEqual(second, first)
  assert.equal(calls.length, count)
})

test('an environment whose Python has been removed from the machine is created again', async t => {
  const { root, workspaceRoot, venvDir } = await workspace(t)
  const { exec, calls } = runner()
  const base = join(root, 'python3.12')
  await writeFile(base, '')
  await mkdir(join(venvDir, 'bin'), { recursive: true })
  await symlink(base, join(venvDir, 'bin', 'python'))
  await writeFile(join(venvDir, '.forge-ready'), '')
  await ensureCodeVenv({ workspaceRoot, exec })
  assert.equal(created(calls).length, 0)

  await rm(base)
  const python = await ensureCodeVenv({ workspaceRoot, exec })
  assert.equal(created(calls).length, 1)
  assert.equal(existsSync(python.python), true)
})

test('a half-created environment without the ready mark is created again', async t => {
  const { workspaceRoot, venvDir } = await workspace(t)
  await mkdir(join(venvDir, 'bin'), { recursive: true })
  await writeFile(join(venvDir, 'bin', 'python'), '#!/bin/sh\necho "Python 3.12.3"\n', { mode: 0o755 })
  await writeFile(join(venvDir, 'model-package.txt'), 'remove when interpreter is rebuilt')
  const { exec, calls } = runner()

  const python = await ensureCodeVenv({ workspaceRoot, exec })

  assert.equal(python.python, join(venvDir, 'bin', 'python'))
  assert.equal(created(calls).length, 1)
  assert.equal(existsSync(join(venvDir, '.forge-ready')), true)
  assert.equal(existsSync(join(venvDir, 'model-package.txt')), false)
})

test('sessions that start at the same time create it once', async t => {
  const { workspaceRoot, venvDir } = await workspace(t)
  const { exec, calls } = runner()

  const [first, second] = await Promise.all([
    ensureCodeVenv({ workspaceRoot, exec }),
    ensureCodeVenv({ workspaceRoot, exec }),
  ])

  assert.equal(first.python, join(venvDir, 'bin', 'python'))
  assert.deepEqual(second, first)
  assert.equal(created(calls).length, 1)
})

test('a failed creation leaves nothing behind and says why', async t => {
  const { workspaceRoot, venvDir } = await workspace(t)
  const { exec } = runner({ fail: true })

  await assert.rejects(ensureCodeVenv({ workspaceRoot, exec }), error => {
    assert.equal(error.code, 'FORGE_CODE_ENV_MISSING')
    assert.match(error.message, /no network/)
    return true
  })
  assert.equal(existsSync(venvDir), false)
})

test('library preparation retries on the next session and preserves the environment', async t => {
  const { workspaceRoot, venvDir } = await workspace(t)
  const firstRunner = runner({ installFails: true })
  const first = await ensureCodeVenv({ workspaceRoot, exec: firstRunner.exec })
  assert.match(first.warning, /numpy and Pillow could not be installed/)
  await writeFile(join(venvDir, 'model-package.txt'), 'keep me')

  const secondRunner = runner()
  const second = await ensureCodeVenv({ workspaceRoot, exec: secondRunner.exec })
  assert.equal(second.warning, undefined)
  assert.equal(existsSync(join(venvDir, '.forge-libraries-ready')), true)
  assert.equal(await readFile(join(venvDir, 'model-package.txt'), 'utf8'), 'keep me')
})

test('a dangling .forge-code symlink is rejected', async t => {
  const { root, workspaceRoot } = await workspace(t)
  await mkdir(workspaceRoot, { recursive: true })
  await symlink(join(root, 'missing-target'), join(workspaceRoot, '.forge-code'))
  await assert.rejects(ensureCodeVenv({ workspaceRoot, exec: runner().exec }), {
    code: 'FORGE_CODE_ENV_MISSING',
    message: /must not be a symbolic link/,
  })
})

test('a failed preinstall is retried through workspace-write confinement with session uv variables', async t => {
  const { workspaceRoot, venvDir } = await workspace(t)
  const firstRunner = runner({ installFails: true })
  await ensureCodeVenv({ workspaceRoot, exec: firstRunner.exec })
  const secondRunner = runner()
  const confined = []
  const result = await ensureCodeVenv({
    workspaceRoot,
    exec: secondRunner.exec,
    confine: async (argv, signal, mode) => {
      confined.push([argv, signal, mode])
      return { argv }
    },
  })
  assert.equal(result.warning, undefined)
  assert.equal(confined.length, 1)
  assert.equal(confined[0][2], 'workspace-write')
  const install = secondRunner.optionsSeen.at(-1).options
  assert.equal(install.env.VIRTUAL_ENV, venvDir)
  assert.equal(install.env.UV_NO_CACHE, '1')
  assert.equal(install.env.UV_LINK_MODE, 'copy')
})

test('a read-only session also confines a failed preinstall as workspace-write', async t => {
  const { workspaceRoot } = await workspace(t)
  const firstRunner = runner({ installFails: true })
  await ensureCodeVenv({ workspaceRoot, exec: firstRunner.exec })
  const confined = []
  await ensureCodeVenv({
    workspaceRoot,
    exec: runner().exec,
    confine: async argv => {
      confined.push(argv)
      return { argv }
    },
  })
  assert.equal(confined.length, 1)
})

test('a .gitignore symlink is left untouched while the environment is created', async t => {
  const { root, workspaceRoot } = await workspace(t)
  await mkdir(join(workspaceRoot, '.forge-code'), { recursive: true })
  const target = join(root, 'outside-gitignore')
  await writeFile(target, 'keep this file\n')
  await symlink(target, join(workspaceRoot, '.forge-code', '.gitignore'))
  await ensureCodeVenv({ workspaceRoot, exec: runner().exec })
  assert.equal(await readFile(target, 'utf8'), 'keep this file\n')
})

test('without uv and without Python there is nothing to create it with', async t => {
  const { workspaceRoot } = await workspace(t)
  const { exec } = runner({ uv: false, python: false })

  await assert.rejects(ensureCodeVenv({ workspaceRoot, exec }), { code: 'FORGE_CODE_ENV_MISSING' })
})

test('a caller that arrives while the environment is being created shares its outcome', async t => {
  const { workspaceRoot, venvDir } = await workspace(t)
  const { exec, calls } = runner({ uv: false, fail: true })

  const first = ensureCodeVenv({ workspaceRoot, exec })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(existsSync(join(venvDir, 'bin', 'python')), true)
  const second = ensureCodeVenv({ workspaceRoot, exec })
  const results = await Promise.allSettled([first, second])

  for (const result of results) {
    assert.equal(result.status, 'rejected')
    assert.equal(result.reason.code, 'FORGE_CODE_ENV_MISSING')
  }
  assert.equal(created(calls).length, 1)
})

test('a Python older than 3.10 is not used', async t => {
  const { workspaceRoot } = await workspace(t)
  const { exec, calls } = runner({ uv: false, pythonVersion: 'Python 3.9.18' })

  await assert.rejects(ensureCodeVenv({ workspaceRoot, exec }), { code: 'FORGE_CODE_ENV_MISSING' })
  assert.deepEqual(created(calls), [])
})
