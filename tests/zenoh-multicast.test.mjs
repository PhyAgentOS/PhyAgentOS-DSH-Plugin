import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse as parseYaml } from 'yaml'

import {
  checkEnvironment,
  EnvironmentCode,
  ForgeCatalog,
  isRemoteCoordinatorAddr,
  resolveZenohMulticastEnv,
  SkillRuntimeManager,
  validateConfig,
} from '../packages/core/lib/index.js'

async function freePort() {
  return new Promise(resolvePort => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolvePort(port))
    })
  })
}

async function makeForge2Skill(gatewayUrl, forgeVersion = '2') {
  const home = await mkdtemp(join(tmpdir(), 'forge-zenoh-'))
  const dir = join(home, 'skills', 'demo')
  await mkdir(join(dir, 'profiles', 'default'), { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), '# demo\n')
  await writeFile(join(dir, 'profiles', 'default', 'dataflow.yaml'), 'nodes:\n  - id: probe\n    path: /bin/true\n')
  await writeFile(join(dir, 'skill.yaml'), [
    'manifest_version: 2',
    `forge_version: "${forgeVersion}"`,
    'name: demo',
    'version: 0.1.0',
    'description: demo',
    `gateway_url: ${gatewayUrl}`,
    'profiles:',
    '  default:',
    '    dataflow: profiles/default/dataflow.yaml',
    '',
  ].join('\n'))
  return home
}

/** Fake dora1 recording subcommand + DORA_ZENOH_MULTICAST + DORA_ZENOH_LISTEN on every call. */
async function makeRecordingDora(bin, log, { coordinatorInitiallyDown = false } = {}) {
  const script = join(bin, 'dora1')
  const readyMarker = join(bin, 'coord.ready')
  if (!coordinatorInitiallyDown) await writeFile(readyMarker, 'ready')
  await writeFile(script, `#!/bin/sh
echo "cmd=$1 multicast=\${DORA_ZENOH_MULTICAST:-<unset>} listen=\${DORA_ZENOH_LISTEN:-<unset>} coord=\${DORA_COORDINATOR_ADDR:-<unset>}" >> "${log}"
case "$1" in
  --version) echo "dora-cli 1.2.0" ;;
  list)
    if [ -f "${readyMarker}" ]; then exit 0; else exit 1; fi
    ;;
  up)
    echo ready > "${readyMarker}"
    exit 0
    ;;
  start)
    node -e 'require("http").createServer((q,s)=>s.end("{\\"ok\\":true,\\"tools\\":[]}")).listen(Number(process.env.DEMO_Z_PORT),"127.0.0.1")' >/dev/null 2>&1 &
    echo $! > "$DEMO_Z_PID"
    exit 0
    ;;
  run)
    node -e 'require("http").createServer((q,s)=>s.end("{\\"ok\\":true,\\"tools\\":[]}")).listen(Number(process.env.DEMO_Z_PORT),"127.0.0.1")' >/dev/null 2>&1 &
    echo $! > "$DEMO_Z_PID"
    sleep 30
    ;;
  stop) exit 0 ;;
esac
`)
  await chmod(script, 0o755)
  return script
}

async function withHarness(options, body) {
  const savedMulticast = process.env['DORA_ZENOH_MULTICAST']
  const savedCoord = process.env['DORA_COORDINATOR_ADDR']
  delete process.env['DORA_ZENOH_MULTICAST']
  delete process.env['DORA_COORDINATOR_ADDR']

  const bin = await mkdtemp(join(tmpdir(), 'forge-zbin-'))
  const log = join(bin, 'calls.log')
  await writeFile(log, '')
  const port = await freePort()
  process.env['DEMO_Z_PORT'] = String(port)
  process.env['DEMO_Z_PID'] = join(bin, 'gw.pid')
  const dora1 = await makeRecordingDora(bin, log, {
    coordinatorInitiallyDown: options.coordinatorInitiallyDown ?? false,
  })
  const home = await makeForge2Skill(`http://127.0.0.1:${port}`, options.forgeVersion ?? '2')
  const catalog = new ForgeCatalog(join(home, 'skills'))
  const manager = new SkillRuntimeManager({
    home,
    catalog,
    registry: { node: async () => ({ url: 'https://example.com/x.tgz' }) },
    dora: dora1,
    dora1,
    startTimeoutMs: 5000,
    pollIntervalMs: 50,
    zenohMulticast: options.zenohMulticast,
    detectDora1Daemons: options.detectDora1Daemons ?? (async () => []),
  })
  try {
    await body({ manager, log, home, dora1 })
  } finally {
    await manager.stop('demo', true).catch(() => undefined)
    try {
      const pid = Number(await readFile(process.env['DEMO_Z_PID'], 'utf8'))
      process.kill(pid, 'SIGKILL')
    } catch { /* gone */ }
    if (savedMulticast === undefined) delete process.env['DORA_ZENOH_MULTICAST']
    else process.env['DORA_ZENOH_MULTICAST'] = savedMulticast
    if (savedCoord === undefined) delete process.env['DORA_COORDINATOR_ADDR']
    else process.env['DORA_COORDINATOR_ADDR'] = savedCoord
    delete process.env['DEMO_Z_PORT']
    delete process.env['DEMO_Z_PID']
    await rm(home, { recursive: true, force: true })
    await rm(bin, { recursive: true, force: true })
  }
}

test('resolveZenohMulticastEnv follows precedence: host env > runtime.zenohMulticast > default off', () => {
  assert.equal(resolveZenohMulticastEnv(undefined, {}), 'off')
  assert.equal(resolveZenohMulticastEnv(false, {}), 'off')
  assert.equal(resolveZenohMulticastEnv(true, {}), 'on')
  assert.equal(resolveZenohMulticastEnv(false, { DORA_ZENOH_MULTICAST: 'on' }), 'on')
  assert.equal(resolveZenohMulticastEnv(true, { DORA_ZENOH_MULTICAST: 'off' }), 'off')
})

test('isRemoteCoordinatorAddr distinguishes loopback from remote LAN/VPN hosts', () => {
  assert.equal(isRemoteCoordinatorAddr(undefined), false)
  assert.equal(isRemoteCoordinatorAddr(''), false)
  assert.equal(isRemoteCoordinatorAddr('127.0.0.1'), false)
  assert.equal(isRemoteCoordinatorAddr('127.0.0.1:6013'), false)
  assert.equal(isRemoteCoordinatorAddr('localhost:6013'), false)
  assert.equal(isRemoteCoordinatorAddr('[::1]:6013'), false)
  assert.equal(isRemoteCoordinatorAddr('0.0.0.0'), false)
  assert.equal(isRemoteCoordinatorAddr('10.10.0.125'), true)
  assert.equal(isRemoteCoordinatorAddr('10.10.0.125:6013'), true)
  assert.equal(isRemoteCoordinatorAddr('ws://100.64.0.1:6013'), true)
  assert.equal(isRemoteCoordinatorAddr('gpu-server.internal'), true)
})

test('validateConfig accepts runtime.zenohMulticast boolean and rejects non-booleans', () => {
  const valid = validateConfig({ runtime: { dora1: '/usr/bin/dora1', zenohMulticast: false } })
  assert.equal(valid.runtime?.zenohMulticast, false)
  assert.throws(
    () => validateConfig({ runtime: { zenohMulticast: 'off' } }),
    /runtime\.zenohMulticast/,
  )
})

test('Forge 2 start injects DORA_ZENOH_MULTICAST=off into dora1 up and start (leaving DORA_ZENOH_LISTEN unset and dataflow.yaml clean)', async () => {
  await withHarness({ coordinatorInitiallyDown: true }, async ({ manager, log, home }) => {
    const state = await manager.start('demo', 'default')
    assert.equal(state.status, 'healthy')
    assert.equal(state.warnings, undefined)

    const calls = await readFile(log, 'utf8')
    assert.match(calls, /cmd=up multicast=off listen=<unset>/)
    assert.match(calls, /cmd=start multicast=off listen=<unset>/)

    // DORA_ZENOH_MULTICAST is a reserved Dora 1.x control-plane env var and must NOT
    // be written into dataflow.yaml node env blocks.
    const envRoot = join(home, 'runtime/env/demo/default')
    const [hash] = await readdir(envRoot)
    const dataflow = parseYaml(await readFile(join(envRoot, hash, 'launch/profiles/default/dataflow.yaml'), 'utf8'))
    assert.equal(dataflow.nodes[0].env.DORA_ZENOH_MULTICAST, undefined)
  })
})

test('Forge 2 run mode and runtime.zenohMulticast=true / host env override work as specified', async () => {
  await withHarness({ zenohMulticast: true }, async ({ manager, log }) => {
    const state = await manager.start('demo', 'default', { launch: 'run' })
    assert.equal(state.status, 'healthy')
    assert.match(await readFile(log, 'utf8'), /cmd=run multicast=on listen=<unset>/)
  })

  await withHarness({ zenohMulticast: false }, async ({ manager, log }) => {
    process.env['DORA_ZENOH_MULTICAST'] = 'on'
    const state = await manager.start('demo', 'default', { launch: 'run' })
    assert.equal(state.status, 'healthy')
    assert.match(await readFile(log, 'utf8'), /cmd=run multicast=on listen=<unset>/)
  })
})

test('Forge 1 bundles do not receive DORA_ZENOH_MULTICAST', async () => {
  await withHarness({ forgeVersion: '1', coordinatorInitiallyDown: true }, async ({ manager, log }) => {
    const state = await manager.start('demo', 'default')
    assert.equal(state.status, 'healthy')
    const calls = await readFile(log, 'utf8')
    assert.match(calls, /cmd=up multicast=<unset>/)
    assert.match(calls, /cmd=start multicast=<unset>/)
  })
})

test('remote DORA_COORDINATOR_ADDR fails fast when unreachable instead of spawning local dora1 up', async () => {
  await withHarness({ coordinatorInitiallyDown: true }, async ({ manager, log }) => {
    process.env['DORA_COORDINATOR_ADDR'] = '10.10.0.50'
    await assert.rejects(
      () => manager.start('demo', 'default'),
      /remote dora coordinator at 10\.10\.0\.50/,
    )
    const calls = await readFile(log, 'utf8')
    assert.doesNotMatch(calls, /cmd=up/)
  })
})

test('pre-existing multicast-enabled local dora1 daemon is warned (not killed) on start and environment check', async () => {
  const exposedDaemon = async () => [{
    pid: 42424,
    multicastDisabled: false,
    cmdline: 'dora1 daemon --quiet --coordinator-port 6013',
  }]
  await withHarness({ coordinatorInitiallyDown: false, detectDora1Daemons: exposedDaemon }, async ({ manager, home, dora1 }) => {
    const state = await manager.start('demo', 'default')
    assert.equal(state.status, 'healthy')
    assert.equal(state.warnings?.length, 1)
    assert.match(state.warnings[0], /pid 42424/)
    assert.match(state.warnings[0], /DORA_ZENOH_MULTICAST=off/)

    const report = await checkEnvironment({
      home,
      dora: dora1,
      dora1,
      offline: true,
      writeReport: false,
      detectDora1Daemons: exposedDaemon,
      env: {},
      exec: async (file) => file.endsWith('python3')
        ? { stdout: 'Python 3.12.3\n' }
        : { stdout: 'dora-cli 1.2.0\n' },
    })
    const check = report.checks.find(item => item.id === 'dora1.zenoh_multicast')
    assert.equal(check?.status, 'warn')
    assert.equal(check?.code, EnvironmentCode.dora1ZenohMulticast)
    assert.match(check?.hint ?? '', /DORA_ZENOH_MULTICAST=off/)
  })
})
