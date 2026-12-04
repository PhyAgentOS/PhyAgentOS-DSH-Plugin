import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse } from 'yaml'

import { ForgeError } from './errors.js'
import type { ForgeManifest } from './manifest.js'

const SOURCE_INDEX = 'sources/manifest.yaml'
const GUIDE = 'docs/SOURCE.md'
const ROOTS = ['sources', 'nodes', 'deploy', 'support/fakeplant', 'scripts']
const CODE = /\.(?:py|pyi|rs|c|cc|cpp|cxx|cu|h|hpp|go|js|mjs|ts|sh|bash|java|kt|lua|rb)$/i
const MAX_TEXT = 1024 * 1024
const SKIP = new Set(['build', 'node_modules', 'venv', '__pycache__'])
const ID = /^[a-zA-Z0-9_][\w.-]*$/

function invalid(message: string): never {
  throw new ForgeError('FORGE_SOURCE_INVALID', message)
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safePath(path: unknown): path is string {
  return typeof path === 'string' && path.split('/').every(part => ID.test(part))
}

// The developer's working tree may contain links even though skill archives cannot.
async function inspect(root: string, path: string) {
  if (!safePath(path)) invalid(`invalid bundle path: ${path}`)
  let current = root
  let info
  try {
    for (const part of path.split('/')) {
      current = join(current, part)
      info = await lstat(current)
      if (info.isSymbolicLink()) invalid(`link in bundle path: ${path}`)
    }
    return info
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function text(root: string, path: string): Promise<string> {
  const info = await inspect(root, path)
  if (!info?.isFile() || !info.size || info.size > MAX_TEXT) invalid(`expected a nonempty text file up to 1 MiB: ${path}`)
  const content = await readFile(join(root, path), 'utf8')
  if (content.includes('\0') || content.includes('\uFFFD')) invalid(`expected UTF-8 text: ${path}`)
  return content
}

async function yaml(root: string, path: string) {
  const content = await text(root, path)
  try {
    return parse(content) as unknown
  } catch (error) {
    invalid(`${path}: ${(error as Error).message}`)
  }
}

function sourcePart(part: string): boolean {
  return ID.test(part) && !SKIP.has(part) && !part.endsWith('.egg-info')
}

async function localFiles(root: string, path: string, files: string[]): Promise<void> {
  const info = await inspect(root, path)
  if (info?.isFile()) {
    if (info.size && info.size <= MAX_TEXT && CODE.test(path)) files.push(path)
  } else if (info?.isDirectory()) {
    for (const entry of await readdir(join(root, path), { withFileTypes: true })) {
      if (!sourcePart(entry.name)) continue
      if (entry.isDirectory() || CODE.test(entry.name)) await localFiles(root, path + '/' + entry.name, files)
    }
  }
}

interface Source {
  artifact_id?: string
  repository_url?: string
  tag?: string
  commit_sha?: string
  path?: string
  browse_url?: string
  local_path?: string
}

async function sourceIndex(root: string, manifest: ForgeManifest) {
  if (!(await inspect(root, SOURCE_INDEX))) return undefined
  const data = await yaml(root, SOURCE_INDEX)
  if (!record(data) || data.version !== 1 || !record(data.nodes)) invalid(`${SOURCE_INDEX} requires version: 1 and a nodes map`)
  const guide = (await inspect(root, GUIDE))?.isFile() ? GUIDE : undefined
  const files: string[] = []
  const nodes: Record<string, Source> = Object.create(null)
  for (const [id, item] of Object.entries(data.nodes)) {
    if (!ID.test(id) || !record(item)) invalid(`invalid source entry: ${id}`)
    const lock = Object.hasOwn(manifest.artifacts, id) ? manifest.artifacts[id] : undefined
    if (item.artifact_id !== lock?.artifactId) invalid(`${id}: artifact_id must match skill.yaml`)
    const source: Source = { artifact_id: lock?.artifactId }
    if (['repository_url', 'tag', 'commit_sha', 'path'].some(key => item[key] !== undefined)) {
      const { repository_url, tag, commit_sha, path = '.' } = item
      if (typeof repository_url !== 'string' || !/^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/.test(repository_url)
        || !safePath(repository_url.slice('https://github.com/'.length)) || typeof tag !== 'string' || !safePath(tag)
        || typeof commit_sha !== 'string' || !/^[a-f0-9]{40}$/.test(commit_sha) || (path !== '.' && !safePath(path))) {
        invalid(`${id}: require GitHub repository_url, release tag, full commit_sha and safe repository path`)
      }
      const release = tag.split('/').at(-1)
      if (lock && release !== lock.version && release !== 'v' + lock.version) invalid(`${id}: tag does not match ${lock.version}`)
      Object.assign(source, {
        repository_url, tag, commit_sha, path,
        browse_url: `${repository_url}/tree/${commit_sha}${path === '.' ? '' : '/' + path}`,
      })
    }
    if (item.local_path !== undefined || !source.repository_url) {
      const path = item.local_path
      if (!safePath(path) || !path.split('/').every(sourcePart)
        || !ROOTS.some(base => path.startsWith(base + '/') || path === base)) {
        invalid(`${id}: require a bundle-relative local_path under ${ROOTS.join(', ')}`)
      }
      const before = files.length
      await localFiles(root, path, files)
      if (files.length === before) invalid(`${id}: no source files in ${path}`)
      source.local_path = path
    }
    nodes[id] = source
  }
  const bindings = data.bindings ?? {}
  if (!record(bindings)) invalid('bindings must map profile ids to node aliases')
  for (const [profile, aliases] of Object.entries(bindings)) {
    if (!Object.hasOwn(manifest.profiles, profile) || !record(aliases)) invalid(`invalid source bindings for ${profile}`)
    for (const [alias, id] of Object.entries(aliases)) {
      if (!ID.test(alias) || typeof id !== 'string' || !nodes[id]) invalid(`unknown source binding ${profile}.${alias}`)
    }
  }
  return { nodes, bindings, guide, files: [...new Set(files)].sort() }
}

export async function skillSource(root: string, manifest: ForgeManifest, file?: string) {
  const index = await sourceIndex(root, manifest)
  const identity = { name: manifest.name, version: manifest.version, indexed: !!index }
  const files = index?.files ?? []
  if (!index) {
    for (const path of ROOTS) await localFiles(root, path, files)
    files.sort()
  }
  if (file !== undefined) {
    if (!files.includes(file)) throw new ForgeError('FORGE_FILE_INVALID', 'choose a source file listed by forge_skill_source')
    return { ...identity, file, content: await text(root, file) }
  }
  const artifacts = Object.values(manifest.artifacts).map(({ nodeId, artifactId, version }) => ({ nodeId, artifactId, version }))
  if (index) return { ...identity, ...index, artifacts }
  return {
    ...identity, files, artifacts,
    hint: 'Read SKILL.md with forge_skill_read for source links. Verify artifact pins with forge_node_info before using forge_node_source.',
  }
}
