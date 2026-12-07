import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { stringify } from 'yaml'

import { ForgeOperations, validateBundle } from '../packages/core/lib/index.js'
import { installFromArchive } from '../packages/core/lib/install.js'
import { packageSkill } from '../packages/core/lib/package.js'

register('../scripts/support/stub-loader.mjs', import.meta.url)
const { registerForgeTools } = await import('../packages/skill/lib/tools.js')
const name = 'minimal-grasp'
const file = 'nodes/custom/src/main.py'
const content = 'print("bundled")\n'
const pin = {
  artifact_id: 'gateway-1.0.2-linux-x86_64-tar-gz',
  repository_url: 'https://github.com/PhyAgentOS/adapter-forge-gateway',
  tag: 'v1.0.2',
  commit_sha: 'b5d9c591fe60d8115a412d877bfb0efd98fbd091',
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'forge-sources-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, 'skills', name)
  await cp('fixtures/skills/minimal-grasp', dir, { recursive: true })
  const put = async (path, value) => {
    await mkdir(join(dir, path, '..'), { recursive: true })
    await writeFile(join(dir, path), value)
  }
  await put('profiles/mujoco-piper/dataflow.yaml', 'nodes: [{id: gateway}, {id: left}]')
  await put(file, content)
  await put('docs/SOURCE.md', 'See gateway and custom sources.')
  const index = {
    version: 1,
    nodes: { gateway: { ...pin }, custom: { local_path: 'nodes/custom/src' } },
    bindings: { 'mujoco-piper': { left: 'custom' } },
  }
  const save = () => put('sources/manifest.yaml', stringify(index))
  const pack = () => packageSkill({ bundleDir: dir, outputDir: join(home, 'dist') })
  return { dir, home, put, pack, index, save, ops: new ForgeOperations({ home }) }
}

test('legacy skills can be packaged, listed and read without an index', async t => {
  const { dir, home, ops, pack, put } = await fixture(t)
  await put('nodes/custom/venv/ignore.py', 'hidden')
  const report = await validateBundle(dir)
  assert.ok(report.ok)
  assert.ok(!report.issues.some(i => i.code.startsWith('FORGE_SOURCE')))
  assert.ok((await pack()).ok)
  const list = await ops.skillSource(name)
  assert.equal(list.indexed, false)
  assert.deepEqual(list.files, [file])
  assert.equal(list.artifacts[0].artifactId, pin.artifact_id)
  const { stdout } = await promisify(execFile)(process.execPath, ['packages/cli/bin/forge.mjs', 'skill-source', name, file],
    { env: { ...process.env, DSH_FORGE_HOME: home } })
  assert.equal(JSON.parse(stdout).content, content)
  for (const path of ['../main.py', '/tmp/main.py', 'skill.yaml', 'nodes/custom/venv/ignore.py']) {
    await assert.rejects(ops.skillSource(name, path), { code: 'FORGE_FILE_INVALID' })
  }
})

test('an indexed package round-trips through install and the actual DSH tool handler', async t => {
  const { home, save, pack, put, index } = await fixture(t)
  index.nodes.gateway.path = 'packages/gateway'
  await put('scripts/unlisted.py', 'unlisted')
  await save()
  const { archivePath } = await pack()
  const fresh = join(home, 'fresh')
  await installFromArchive(archivePath, { skillsRoot: join(fresh, 'skills') })
  const tools = new Map()
  registerForgeTools({ tools: { register: tool => tools.set(tool.name, tool) } },
    { operations: new ForgeOperations({ home: fresh }), roots: [] })
  const lookup = tools.get('forge_skill_source').execute
  const list = await lookup({ name })
  assert.equal(list.indexed, true)
  assert.equal(list.nodes.gateway.browse_url, pin.repository_url + '/tree/' + pin.commit_sha + '/packages/gateway')
  assert.equal(list.bindings['mujoco-piper'].left, 'custom')
  assert.deepEqual(list.files, [file])
  assert.equal((await lookup({ name, file })).content, content)
  assert.equal((await lookup({ name, file: 'scripts/unlisted.py' })).code, 'FORGE_FILE_INVALID')
})

test('invalid pins or local roots affect only an explicit source request', async t => {
  const { dir, home, ops, save, pack, put, index } = await fixture(t)
  const original = structuredClone(index)
  await put('sources/venv/hidden.py', 'hidden')
  for (const change of [
    i => { i.nodes.gateway.artifact_id = 'wrong' },
    i => { i.nodes.gateway.tag = 'v2.0.0' },
    i => { i.nodes.gateway.commit_sha = 'main' },
    i => { i.nodes.gateway.repository_url = 'https://example.com/x/y' },
    i => { i.nodes.gateway.path = '../other' },
    i => { i.bindings['mujoco-piper'].left = 'unknown' },
    i => { i.nodes.custom.local_path = 'sources/missing' },
    i => { i.nodes.custom.local_path = 'sources/venv' },
    i => { i.nodes.custom.local_path = 'nodes/../secrets' },
  ]) {
    Object.assign(index, structuredClone(original))
    change(index)
    await save()
    await assert.rejects(ops.skillSource(name), { code: 'FORGE_SOURCE_INVALID' })
  }
  await put('sources/manifest.yaml', 'nodes: [')
  await assert.rejects(ops.skillSource(name), { code: 'FORGE_SOURCE_INVALID' })
  assert.ok((await validateBundle(dir)).ok)
  const { archivePath } = await pack()
  const fresh = join(home, 'fresh')
  await installFromArchive(archivePath, { skillsRoot: join(fresh, 'skills') })
  assert.equal((await new ForgeOperations({ home: fresh }).inspect(name)).name, name)
})

test('a partial index works without a guide and linked trees cannot be read', async t => {
  const { dir, save, index, ops } = await fixture(t)
  delete index.nodes.gateway
  await save()
  await rm(join(dir, 'docs/SOURCE.md'))
  const list = await ops.skillSource(name)
  assert.equal(list.guide, undefined)
  assert.equal(list.artifacts[0].artifactId, pin.artifact_id)
  assert.deepEqual(list.files, [file])
  await symlink(join(dir, 'nodes/custom/src'), join(dir, 'sources/linked'))
  index.nodes.custom.local_path = 'sources/linked'
  await save()
  await assert.rejects(ops.skillSource(name, 'sources/linked/main.py'), /link in bundle path/)
})
