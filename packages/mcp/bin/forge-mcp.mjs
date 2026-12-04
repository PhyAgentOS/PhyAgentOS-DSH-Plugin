#!/usr/bin/env node
/**
 * MCP stdio server for Forge skill management.
 *
 * Newline-delimited JSON-RPC; every tool maps onto ForgeOperations, the same
 * layer the DSH tools and the CLI use. The runtime gateway (Forge Tool API) is
 * still the execution boundary — this server only exposes the management and
 * forwarding surface to non-DSH agent hosts.
 */
import { createInterface } from 'node:readline'

import { ForgeOperations, resolveForgeHome } from '@x-era/forge-core'

const PROTOCOL_VERSION = '2024-11-05'
const home = resolveForgeHome(process.env.DSH_FORGE_HOME)
const operations = new ForgeOperations({ home })
await operations.runtime.load()

const tool = (name, description, properties = {}, required = []) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
})
const str = description => ({ type: 'string', description })
const bool = description => ({ type: 'boolean', description })
const num = description => ({ type: 'number', description })

const TOOLS = [
  tool('forge_skill_list', 'List installed Forge skills and their runtime state.', {}, []),
  tool('forge_skill_search', 'Search the Forge resource registry.', { query: str('Optional search text') }, []),
  tool('forge_skill_inspect', 'Inspect one installed skill (profiles, artifacts, checks).', { name: str('Skill name') }, ['name']),
  tool('forge_skill_read', 'Read the SKILL.md of one installed skill.', { name: str('Skill name') }, ['name']),
  tool('forge_skill_install', 'Install or update a skill as a background job.', { name: str('Registry skill name'), nodes: bool('Also install nodes (default true)'), version: str('Pin a published version') }, ['name']),
  tool('forge_skill_versions', 'List published versions of a skill.', { name: str('Registry skill name') }, ['name']),
  tool('forge_install_status', 'Read one install job or recent jobs.', { job_id: str('Job id') }, []),
  tool('forge_install_cancel', 'Cancel a running install job.', { job_id: str('Job id') }, ['job_id']),
  tool('forge_skill_update', 'Compare installed and registry versions; apply to update.', { name: str('Skill name'), apply: bool('Start the update job'), version: str('Target version') }, ['name']),
  tool('forge_skill_remove', 'Remove an installed skill (runtime stopped first).', { name: str('Skill name') }, ['name']),
  tool('forge_profile_files', 'List editable profile files of a skill.', { name: str('Skill name'), profile: str('Optional profile id') }, ['name']),
  tool('forge_profile_read', 'Read one profile file.', { name: str('Skill name'), profile: str('Profile id'), file: str('File path inside the profile') }, ['name', 'profile', 'file']),
  tool('forge_profile_write', 'Write one profile file (validated, backed up, returns a diff).', { name: str('Skill name'), profile: str('Profile id'), file: str('File path'), content: str('Full new content') }, ['name', 'profile', 'file', 'content']),
  tool('forge_repo_search', 'Search the node repository catalog.', { query: str('Free text'), category: str('framework | adapter | operator | benchmark') }, []),
  tool('forge_repo_info', 'Read one repository entry by repository or node id.', { id_or_node: str('Repository id or node id') }, ['id_or_node']),
  tool('forge_skill_source', 'List GitHub pins and bundled source files or read one listed file.', { name: str('Installed skill name'), file: str('Bundle-relative code file') }, ['name']),
  tool('forge_node_source', 'Read a source file from the pinned revision of a node artifact.', { artifact_id: str('Artifact id'), file: str('Path inside the repo, default README.md'), refresh: bool('Bypass cache') }, ['artifact_id']),
  tool('forge_skill_docs', 'List or read documentation shipped inside a skill.', { name: str('Skill name'), file: str('Optional document path') }, ['name']),
  tool('forge_skill_validate', 'Validate a local bundle directory before installing it.', { path: str('Bundle directory') }, ['path']),
  tool('forge_node_info', 'Look up a locked node artifact and its source repository.', { artifact_id: str('Artifact id') }, ['artifact_id']),
  tool('forge_skill_doctor', 'Diagnose one skill.', { name: str('Skill name'), profile: str('Optional profile id') }, ['name']),
  tool('forge_doctor_report', 'Write a JSON diagnostics report for installed skills.', { name: str('Optional skill name') }, []),
  tool('forge_environment_check', 'Check the local base environment for Forge: dora/dora1, Node, Python, data root, disk, registry, gateway ports.', { offline: bool('Skip the registry probe') }, []),
  tool('forge_environment_setup', 'Bootstrap Forge base runtime dependencies (directories, pinned Forge 1 dora 0.4.1 & Forge 2 dora1 1.0.1 under <home>/support/, optional cordis.patch.yml update) and verify.', {
    dry_run: bool('Preview plan without changing disk'),
    dora_version: str('Forge 1 dora-rs-cli version (default 0.4.1)'),
    dora1_version: str('Forge 2 dora-rs-cli version (default 1.0.1)'),
    dora_binary_path: str('Optional local Forge 1 dora executable'),
    dora1_binary_path: str('Optional local Forge 2 dora1 executable'),
    python: str('Optional Python interpreter or version'),
    index_url: str('Optional PyPI mirror URL'),
    force: bool('Reinstall even if healthy'),
    write_profile_config: bool('Also update cordis.patch.yml'),
    profile: str('DSH profile name (default web)'),
    offline: bool('Skip registry probe during verification'),
  }, []),
  tool('forge_config_read', 'Read forge-skill config from a DSH profile cordis.patch.yml plus available profiles and backups.', { profile: str('DSH profile name') }, []),
  tool('forge_config_write', 'Safely validate, back up and write forge-skill config in cordis.patch.yml (merges by default).', {
    profile: str('DSH profile name'),
    config: { type: 'object', description: 'Forge config object', additionalProperties: true },
    merge: bool('Merge onto current config (default true)'),
  }, ['config']),
  tool('forge_config_restore', 'Restore a cordis.patch.yml.bak-* backup.', { profile: str('DSH profile name'), backup: str('Backup filename') }, ['backup']),
  tool('forge_runtime_start', 'Start a skill runtime for one profile and wait until ready.', { name: str('Skill name'), profile: str('Profile id'), mode: { type: 'string', enum: ['start', 'run'], description: 'start (coordinator) or run (isolated)' } }, ['name', 'profile']),
  tool('forge_runtime_status', 'Read runtime state for one skill.', { name: str('Skill name') }, ['name']),
  tool('forge_runtime_stop', 'Stop a skill runtime.', { name: str('Skill name'), force: bool('Force stop') }, ['name']),
  tool('forge_runtime_logs', 'Read the tail of a runtime log.', { name: str('Skill name'), lines: num('Line count, default 120') }, ['name']),
  tool('forge_tool_context', 'Read a ToolSpec context without invoking.', { name: str('Skill name'), tool_id: str('Tool id') }, ['name', 'tool_id']),
  tool('forge_tool_call', 'Invoke a Forge tool on a running skill (actions/sessions wait via Gateway SSE by default; set wait=false for async invocation_id).', {
    name: str('Skill name'),
    tool_id: str('Tool id'),
    arguments: { type: 'object', description: 'Tool arguments', additionalProperties: true },
    wait: bool('Wait for async 202 invocations over Gateway SSE until terminal (default true)'),
    wait_timeout_ms: num('Optional SSE wait timeout in milliseconds (default 120000)'),
  }, ['name', 'tool_id']),
  tool('forge_invocation_wait', 'Wait for an async invocation over Gateway SSE until terminal and return status/outputs.', {
    name: str('Skill name'),
    invocation_id: str('Invocation id'),
    timeout_ms: num('Optional SSE wait timeout in milliseconds (default 120000)'),
  }, ['name', 'invocation_id']),
  tool('forge_invocation_read', 'Read one-shot status and result snapshot of an invocation (prefer forge_invocation_wait over polling).', { name: str('Skill name'), invocation_id: str('Invocation id') }, ['name', 'invocation_id']),
  tool('forge_cache_summary', 'Summarize the node cache.', {}, []),
  tool('forge_cache_gc', 'Remove unreferenced node artifacts.', { dry_run: bool('Measure only') }, []),
  tool('forge_model_search', 'Search or list local Forge model weights under <home>/models.', { query: str('Optional free-text query'), id: str('Optional exact model id'), tag: str('Optional tag filter'), skill: str('Optional referencing skill name') }, []),
  tool('forge_model_info', 'Inspect one local model by id and optional revision.', { id: str('Model id'), revision: str('Optional revision') }, ['id']),
  tool('forge_model_verify', 'Verify a local model weight file SHA256 against receipt.json.', { id: str('Model id'), revision: str('Optional revision') }, ['id']),
  tool('forge_skill_export', 'Export a skill as a portable SKILL.md directory.', { name: str('Skill name'), out: str('Output directory') }, ['name']),
]

async function dispatch(name, args) {
  switch (name) {
    case 'forge_skill_list': return operations.list()
    case 'forge_skill_search': return { registry: operations.registry.baseUrl, skills: await operations.search(args.query ?? '') }
    case 'forge_skill_inspect': return operations.inspect(args.name)
    case 'forge_skill_read': return operations.read(args.name)
    case 'forge_skill_install': return operations.install(args.name, args.nodes !== false, args.version)
    case 'forge_skill_versions': return operations.listSkillVersions(args.name)
    case 'forge_install_status': return args.job_id === undefined ? operations.jobList(10) : operations.jobStatus(args.job_id)
    case 'forge_install_cancel': return { cancelled: operations.cancelJob(args.job_id) }
    case 'forge_skill_update': return operations.update(args.name, args.apply === true, args.version)
    case 'forge_skill_remove': return operations.remove(args.name)
    case 'forge_profile_files': return { profiles: (await operations.profileTree()).find(skill => skill.name === args.name)?.profiles ?? [] }
    case 'forge_profile_read': return operations.profileRead(args.name, args.profile, args.file)
    case 'forge_profile_write': return operations.profileWrite(args.name, args.profile, args.file, args.content)
    case 'forge_repo_search': return { repositories: operations.listRepositories(args.query, args.category) }
    case 'forge_repo_info': return operations.repository(args.id_or_node) ?? { error: `no catalog entry for ${args.id_or_node}` }
    case 'forge_skill_source': return operations.skillSource(args.name, args.file)
    case 'forge_node_source': return operations.nodeSource(args.artifact_id, args.file ?? 'README.md', args.refresh === true)
    case 'forge_skill_docs': return args.file === undefined ? operations.skillDocs(args.name) : operations.readSkillDoc(args.name, args.file)
    case 'forge_skill_validate': return operations.validateLocalBundle(args.path)
    case 'forge_node_info': return operations.nodeInfo(args.artifact_id)
    case 'forge_skill_doctor': return operations.doctor(args.name, args.profile)
    case 'forge_doctor_report': return operations.doctorReport(args.name)
    case 'forge_environment_check': return operations.environmentCheck({ offline: args.offline === true })
    case 'forge_environment_setup': return operations.environmentSetup({
      dryRun: args.dry_run === true,
      doraVersion: args.dora_version,
      dora1Version: args.dora1_version,
      doraBinaryPath: args.dora_binary_path,
      dora1BinaryPath: args.dora1_binary_path,
      python: args.python,
      indexUrl: args.index_url,
      force: args.force === true,
      writeProfileConfig: args.write_profile_config === true,
      profile: args.profile,
      offline: args.offline === true,
    })
    case 'forge_config_read': return operations.configRead(args.profile)
    case 'forge_config_write': return operations.configWrite(args.profile, args.config, { merge: args.merge !== false })
    case 'forge_config_restore': return operations.configRestore(args.profile, args.backup)
    case 'forge_runtime_start': return operations.runtimeStart(args.name, args.profile, args.mode === 'run' ? 'run' : 'start')
    case 'forge_runtime_status': return operations.runtimeStatus(args.name)
    case 'forge_runtime_stop': return operations.runtimeStop(args.name, args.force === true)
    case 'forge_runtime_logs': return { log: await operations.runtimeLogs(args.name, args.lines ?? 120) }
    case 'forge_tool_context': return operations.toolContext(args.name, args.tool_id)
    case 'forge_tool_call': return operations.toolCall(args.name, args.tool_id, args.arguments ?? {}, {
      ...(args.wait === undefined ? {} : { wait: args.wait }),
      ...(args.wait_timeout_ms === undefined ? {} : { waitTimeoutMs: args.wait_timeout_ms }),
    })
    case 'forge_invocation_wait': return operations.invocationWait(args.name, args.invocation_id, args.timeout_ms)
    case 'forge_invocation_read': return operations.invocationRead(args.name, args.invocation_id)
    case 'forge_cache_summary': return operations.cacheSummary()
    case 'forge_cache_gc': return operations.cacheGc(args.dry_run === true)
    case 'forge_model_search': return operations.modelSearch({ query: args.query, id: args.id, tag: args.tag, skill: args.skill })
    case 'forge_model_info': return operations.modelInfo(args.id, args.revision)
    case 'forge_model_verify': return operations.modelVerify(args.id, args.revision)
    case 'forge_skill_export': return operations.exportPortable(args.name, args.out ?? `${home}/portable`)
    default: throw Object.assign(new Error(`unknown tool ${name}`), { code: 'FORGE_USAGE' })
  }
}

const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on('line', line => {
  if (line.trim().length === 0) return
  let request
  try {
    request = JSON.parse(line)
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
    return
  }
  const { id, method, params } = request
  if (id === undefined) return // notification
  void handle(method, params ?? {}).then(result => {
    send({ jsonrpc: '2.0', id, result })
  }).catch(error => {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: error.code === 'FORGE_USAGE' ? -32601 : -32603, message: error instanceof Error ? error.message : String(error) },
    })
  })
})

async function handle(method, params) {
  switch (method) {
    case 'initialize':
      return { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'forge-mcp', version: '0.1.0' } }
    case 'ping':
      return {}
    case 'tools/list':
      return { tools: TOOLS }
    case 'tools/call': {
      const name = params.name
      try {
        const value = await dispatch(name, params.arguments ?? {})
        return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], isError: false }
      } catch (error) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code: error.code ?? 'FORGE_ERROR', message: error.message }) }],
          isError: true,
        }
      }
    }
    default:
      throw Object.assign(new Error(`unknown method ${method}`), { code: 'FORGE_USAGE' })
  }
}
