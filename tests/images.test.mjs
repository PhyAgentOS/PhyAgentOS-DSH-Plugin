import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { ForgeOperations } from '../packages/core/lib/index.js'

register('../scripts/support/stub-loader.mjs', import.meta.url)
const { registerForgeTools } = await import('../packages/skill/lib/tools.js')

const TOP = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
const WRIST = Buffer.from([0x89, 0x50, 0x4e, 0x47, 5, 6, 7, 8])
const SIDE = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 10])
const image = (bytes, contentType = 'image/jpeg') => ({ type: 'image', content_type: contentType, data: bytes.toString('base64') })

/** A gateway whose only tool returns `outputs`, directly for a query or through an invocation for an action. */
async function gateway(t, outputs, semantics) {
  const result = { status: 'succeeded', outputs }
  const replies = {
    '/tools': { tools: [{ tool_id: 'camera.look', semantics, endpoint_id: 'camera', operation: 'look' }] },
    '/tools/camera/look:invoke': { endpoint_id: 'camera', response: { outcome: 'completed', result } },
    '/tools/camera.look:invoke': { invocation_id: 'inv-1', phase: 'dispatching' },
    '/invocations/inv-1': { invocation_id: 'inv-1', phase: 'completed', result },
    '/invocations/inv-1/result': { invocation_id: 'inv-1', status: 'available', result },
  }
  const server = createServer((request, response) => {
    const data = replies[request.url]
    response.statusCode = data === undefined ? 404 : data.phase === 'dispatching' ? 202 : 200
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ ok: data !== undefined, data }))
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  t.after(() => new Promise(resolveClose => {
    server.close(resolveClose)
    server.closeAllConnections()
  }))
  return `http://127.0.0.1:${server.address().port}`
}

/** A DSH attachment store that records what it is given, or refuses the whole batch. */
function attachmentStore(refusal) {
  const saved = []
  return {
    saved,
    saveImages: async inputs => {
      if (refusal !== undefined) throw new Error(refusal)
      saved.push(...inputs)
      return inputs.map(({ data, mediaType, name }) => ({ attachmentId: `sha256:${data.toString('hex')}`, mediaType, bytes: data.length, width: 2, height: 2, name }))
    },
  }
}

/** Run forge_tool_call against a tool returning `outputs`; `content` is what the model receives. */
async function callTool(t, outputs, { store = attachmentStore(), semantics = 'query' } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'forge-images-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const operations = new ForgeOperations({ home })
  const gatewayUrl = await gateway(t, outputs, semantics)
  operations.runtimeStatus = async () => ({ status: 'healthy', gatewayUrl })
  const tools = new Map()
  const services = { attachments: store ?? undefined }
  const ctx = { tools: { register: tool => { tools.set(tool.name, tool); return () => undefined } }, get: name => services[name] }
  registerForgeTools(ctx, { operations, roots: [] })
  const tool = tools.get('forge_tool_call')
  const args = { name: 'demo', tool_id: 'camera.look' }
  const value = await tool.execute(args, {})
  return { operations, value, content: tool.output.render(args, value) }
}

test('forge_tool_call returns each image of a query once, named after its field', async t => {
  const store = attachmentStore()
  const { value, content } = await callTool(t, {
    top: image(TOP),
    arms: [{ side: 'left', wrist: image(WRIST, 'image/png') }],
    views: [image(SIDE)],
    held: true,
  }, { store })

  assert.deepEqual(
    store.saved.map(({ name, data, mediaType }) => [name, Buffer.from(data), mediaType]),
    [['outputs.top', TOP, 'image/jpeg'], ['outputs.arms[0].wrist', WRIST, 'image/png'], ['outputs.views[0]', SIDE, 'image/jpeg']],
  )
  assert.deepEqual(content.map(block => block.type), ['text', 'image', 'image', 'image'])
  assert.deepEqual(content.slice(1).map(block => block.attachment), value.images)

  for (const bytes of [TOP, WRIST, SIDE]) assert.ok(!content[0].text.includes(bytes.toString('base64')))
  assert.equal(JSON.parse(content[0].text).images, undefined)
})

test('only the bytes of an image leave the data', async t => {
  const { content } = await callTool(t, {
    top: { ...image(TOP), camera: 'head', stamp: 1733812345, depth: image(SIDE, 'image/png') },
    frames: [{ status: 'a' }, image(WRIST, 'image/png'), { status: 'b' }],
  })

  const result = JSON.parse(content[0].text)
  const rest = {
    top: { type: 'image', content_type: 'image/jpeg', camera: 'head', stamp: 1733812345, depth: { type: 'image', content_type: 'image/png' } },
    frames: [{ status: 'a' }, { type: 'image', content_type: 'image/png' }, { status: 'b' }],
  }
  assert.deepEqual(result.outputs, rest)
  assert.deepEqual(result.data.data.response.result.outputs, rest)
  assert.deepEqual(content.slice(1).map(block => block.attachment.name), ['outputs.top', 'outputs.top.depth', 'outputs.frames[1]'])
})

test('forge_tool_call returns the images of an action it waited for', async t => {
  const { content } = await callTool(t, { after: image(TOP) }, { semantics: 'action' })

  assert.deepEqual(content.map(block => block.attachment?.name), [undefined, 'outputs.after'])
  assert.equal(JSON.parse(content[0].text).waited, true)
  assert.ok(!content[0].text.includes(TOP.toString('base64')))
})

test('every image the tool returned is attached, even when two are identical', async t => {
  const { content } = await callTool(t, {
    before: image(TOP),
    after: image(TOP),
    step: { outputs: { before: image(TOP) } },
  })

  assert.deepEqual(
    content.slice(1).map(block => block.attachment.name),
    ['outputs.before', 'outputs.after', 'outputs.step.outputs.before'],
  )
})

test('a result without images is rendered exactly as before', async t => {
  const { operations, content } = await callTool(t, { type: 'image', pose: [0.1, 0.2], note: null, views: [] })

  const result = await operations.toolCall('demo', 'camera.look')
  assert.deepEqual(content, [{ type: 'text', text: JSON.stringify(result, null, 2) }])
})

for (const [when, store, reason] of [
  ['there is no attachment store', null, 'no attachment store is available'],
  ['the store refuses them', attachmentStore('Image batch exceeds the limit.'), 'Image batch exceeds the limit.'],
]) {
  test(`the rest of the result is still returned when ${when}`, async t => {
    const { content } = await callTool(t, { top: image(TOP), held: true }, { store })

    assert.equal(content.length, 1)
    const result = JSON.parse(content[0].text)
    assert.equal(result.ok, true)
    assert.deepEqual(result.outputs, { top: { type: 'image', content_type: 'image/jpeg' }, held: true })
    assert.equal(result.imageError, reason)
  })
}
