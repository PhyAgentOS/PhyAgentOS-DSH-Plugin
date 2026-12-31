import { writeFile } from 'node:fs/promises'

import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  ESCALATION_TARGETS,
  approveEscalation,
  sandboxDenialMarker,
  validateEscalationArgs,
  type SandboxMode,
} from '@deepseek-ai/dsh-sandbox'
import { defineTool, type ToolExecutionOutcome, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { ForgeError, newCodeFile, type ForgeOperations, type KernelRunResult, type ResultImage } from '@x-era/forge-core'

import { saveImages } from './images.js'

export const CODE_TOOL_DESCRIPTION = [
  'Run Python in the persistent session of this conversation, in its working directory. Variables, imports and functions stay between calls. Returns what the code prints and the images it passes to show(). The value of the last line is not returned, so print what you want to see. An uncaught error stops the code and returns the failing line and the error message.',
  'The code can call the tools of running Forge 2 skills, the same tools as forge_tool_call. Start a skill with forge_runtime_start first. Example, for a running skill named dual-arm that has a tool named motion.move_pose:',
  '  print(forge.skills())              # names of the running skills',
  '  mybot = forge.skill("dual-arm")    # pick one skill and name it mybot',
  '  print(mybot)                       # list its tools and their parameters',
  '  help(mybot.motion.move_pose)       # one tool in detail: what it does, its parameters and what it returns',
  '  help(mybot)                        # all its tools in detail',
  '  result = mybot.motion.move_pose(arm="left", xyz=[0.3, 0.2, 0.2])            # call the tool, wait until it has finished, get its outputs',
  '  left = mybot.start("motion.move_pose", arm="left", xyz=[0.3, 0.2, 0.2])     # start the tool and go on at once',
  '  right = mybot.start("motion.move_pose", arm="right", xyz=[0.3, -0.2, 0.2])  # now both arms move at the same time',
  '  print(left.wait(), right.wait())   # wait for both and get their outputs',
  'mybot.call("motion.move_pose", ...) does the same as mybot.motion.move_pose(...). Outputs are returned unchanged, so check any status field the tool documents. left.wait(timeout=10) waits at most 10 seconds, then raises TimeoutError while the tool keeps running; left.cancel() stops the tool; left.done() tells whether it has finished. left and right can still be used in later forge_code calls. Start a session tool that never ends by itself with start() and cancel it when done.',
  'A tool that fails raises ToolError (code, message, retryable, details, invocation_id). OutcomeUnknown (the result could not be confirmed) and ToolStopped (the call stopped before it finished) are subclasses. Catch them or let them end the code. When the user stops the code or the time limit is reached, its running calls are cancelled and no more of it runs, finally and except blocks included. Variables are kept. Threads started before the stop can no longer call tools; start new ones. Code that has not stopped within 5 seconds is killed together with the Python session, and all variables are lost.',
  'An image in tool outputs is an Image object: pass it to another tool, or call show(x, caption=None) to see it. x can also be a whole tool result, an image file path, a numpy array, a PIL image or a matplotlib figure. Only images passed to show() are returned.',
  'Conversations in the same working directory share one virtual environment, separate from the system Python. numpy and Pillow are already installed. Install another package with subprocess.run(["uv", "pip", "install", name]), or [sys.executable, "-m", "pip", "install", name] when there is no uv; it can be imported at once. reset=true restarts the session, cancels its running calls and clears its variables.',
  'The code can change the same files as bash: it follows the permission mode of this conversation. In read-only mode it cannot write files or install packages. When a write is denied, send code with sandbox_permissions and justification to ask the user for wider access. Approved code runs in a separate temporary session. Calling skill tools works the same in every mode. When the permission mode or the working directory changes, the session restarts and its variables are gone.',
].join('\n')

const DEFAULT_TIMEOUT_MS = 300000
/** Not the hint of DSH, which says to retry the exact command: this code may have moved the robot before the denial. */
const ESCALATION_HINT = '[sandbox: send code with sandbox_permissions and justification to ask the user for wider access]'

/** What forge_code returns to DSH: text for the model, an optional failure code and saved images. */
interface CodeToolResult {
  readonly ok: boolean
  readonly text: string
  readonly code?: string
  readonly images?: readonly ImageAttachmentRef[]
}

/** The text of a result: what the code printed, and one line for each thing the code could not print itself. */
export function formatCodeResult(result: KernelRunResult, timeoutMs: number): string {
  const lines: string[] = []
  if (result.sessionRestarted !== undefined) lines.push(result.sessionRestarted)
  if (result.crashedEarlier !== undefined) {
    lines.push(`Python session crashed earlier (${result.crashedEarlier}) and has been restarted. All variables are gone.`)
  }
  if (result.outputFile !== undefined) {
    lines.push('path' in result.outputFile
      ? `Output too long. Full output saved to: ${result.outputFile.path}`
      : `Output too long. The full output could not be saved: ${result.outputFile.error}`)
    lines.push(`Last ${result.output.length} characters:`)
  }

  const ending: string[] = []
  if (result.interrupted === 'timeout') ending.push(`Timeout after ${timeoutMs / 1000}s. Code stopped.`)
  if (result.interrupted === 'aborted') ending.push('Code stopped by user.')
  if (result.crashed !== undefined) ending.push(`Python session crashed (${result.crashed}). All variables are gone.`)
  if (result.killed === true) ending.push('Python session killed because the code did not stop within 5s. All variables are gone.')

  const output = result.output.endsWith('\n') ? result.output.slice(0, -1) : result.output
  if (output !== '') lines.push(output)
  else if (ending.length === 0) lines.push('(no output)')
  if (result.stillRunning !== undefined) ending.push(`Still running in the background: ${result.stillRunning.join(', ')}`)
  return [...lines, ...ending].join('\n')
}

/** Give DSH the last images, as many as it takes at once, and save the others to files. The notes tell the model what it does not see. */
async function deliverImages(
  ctx: Context,
  images: readonly ResultImage[],
): Promise<{ readonly images?: readonly ImageAttachmentRef[]; readonly notes: readonly string[] }> {
  if (images.length === 0) return { notes: [] }
  const limit = ctx.get('attachments')?.imageLimits.maxImagesPerMessage ?? images.length
  const split = Math.max(0, images.length - limit)
  const notes = split === 0 ? [] : [await saveToFiles(images.slice(0, split))]
  // DSH keeps only what follows the last slash of a name.
  const shown = images.slice(split).map(image => ({ ...image, name: image.name.replace(/[/\\]/g, '-') }))
  const saved = await saveImages(ctx, shown)
  return 'images' in saved
    ? { images: saved.images, notes }
    : { notes: [...notes, `Images not shown: ${saved.imageError}`] }
}

async function saveToFiles(images: readonly ResultImage[]): Promise<string> {
  const lines = ['Too many images. The others are saved to:']
  try {
    for (const { name, contentType, data } of images) {
      const path = newCodeFile('image', contentType === 'image/jpeg' ? 'jpg' : contentType.slice('image/'.length))
      await writeFile(path, data)
      lines.push(`[${name}]: ${path}`)
    }
  } catch (error) {
    return `Too many images. The others could not be saved: ${(error as Error).message}`
  }
  return lines.join('\n')
}

interface CodeArguments {
  readonly code: string
  readonly reset?: boolean
  readonly sandbox_permissions?: string
  readonly justification?: string
  readonly timeout_ms?: number
}

async function executeCode(
  ctx: Context,
  operations: ForgeOperations,
  args: CodeArguments,
  exec: ToolRunContext,
  session: string,
  timeoutMs: number,
): Promise<CodeToolResult> {
  const policyService = ctx.get('sandboxPolicy')
  const sandboxProvider = ctx.get('sandbox')
  const agent = exec.agent
  const hasEscalation = args.sandbox_permissions !== undefined || args.justification !== undefined
  if (hasEscalation) validateEscalationArgs(args.sandbox_permissions, args.justification)
  if (hasEscalation && policyService === undefined) {
    throw new ForgeError('SANDBOX_UNAVAILABLE', 'sandbox permissions are unavailable because the DSH sandbox policy service is not mounted')
  }
  const policy = policyService?.resolve(agent?.session === undefined ? {} : { session: agent.session })
  const cwd = agent === undefined
    ? policy?.workspaceRoot
    : await ctx.get('workingDirectory')?.ensure(agent, exec.signal)
  let runPolicy = policy
  let temporary = false
  if (args.sandbox_permissions !== undefined && policy !== undefined) {
    const granted = await approveEscalation({
      requestedMode: args.sandbox_permissions,
      effectiveMode: policy.mode,
      subject: 'code',
      justification: args.justification!,
    }, {
      approver: ctx.get('approval'),
      agent,
      callId: exec.callId,
      toolName: 'forge_code',
      signal: exec.signal,
    })
    if (granted !== policy.mode) {
      runPolicy = { ...policy, mode: granted as SandboxMode }
      temporary = true
    }
  }
  if (runPolicy !== undefined && runPolicy.mode !== 'danger-full-access' && policyService !== undefined && sandboxProvider === undefined) {
    throw new ForgeError('SANDBOX_UNAVAILABLE', 'the DSH sandbox service is not available')
  }
  const confine = runPolicy === undefined || runPolicy.mode === 'danger-full-access' || sandboxProvider === undefined
    ? undefined
    : (argv: readonly string[], signal?: AbortSignal, mode?: 'workspace-write') => sandboxProvider.confine(
      argv,
      mode === undefined ? runPolicy! : { ...runPolicy!, mode },
      signal,
    )
  const runSession = temporary ? `${session}:temporary:${exec.callId}` : session
  try {
    const result = await operations.codeRun(runSession, args.code, {
      reset: args.reset === true,
      timeoutMs,
      signal: exec.signal,
      ...(cwd === undefined ? {} : { cwd }),
      ...(runPolicy === undefined ? {} : {
        sandbox: {
          mode: runPolicy.mode,
          workspaceRoot: runPolicy.workspaceRoot,
          ...(confine === undefined ? {} : { confine }),
        },
      }),
    })
    if (temporary && (result.interrupted !== undefined || result.killed === true)) await operations.codeCancel(session)
    const { images, notes } = await deliverImages(ctx, result.images)
    const denial = runPolicy !== undefined && runPolicy.mode !== 'danger-full-access'
      && (result.sandboxDenialSignatures?.some(signature => result.output.toLowerCase().includes(signature.toLowerCase())) === true
        || /\b(?:os error|errno)\s*30\b/i.test(result.output))
    const denialNotes = denial ? [sandboxDenialMarker(runPolicy!.mode), ESCALATION_HINT] : []
    const text = [
      result.environmentWarning,
      // The end of a temporary session cancels its calls.
      formatCodeResult(temporary ? { ...result, stillRunning: undefined } : result, timeoutMs),
      ...notes,
      ...denialNotes,
    ].filter((line): line is string => line !== undefined).join('\n')
    return { ok: result.ok, text, ...(images === undefined ? {} : { images }) }
  } finally {
    if (temporary) await operations.codeDispose(runSession)
  }
}

/** Register forge_code; returns its disposer. */
export function registerCodeTool(ctx: Context, operations: ForgeOperations): () => void {
  const results = new Map<string, CodeToolResult>()
  const output = {
    schema: { type: 'object', additionalProperties: true },
    render: (_args: unknown, value: CodeToolResult): ContentBlock[] => [
      { type: 'text', text: value.text },
      ...(value.images ?? []).map(attachment => ({ type: 'image' as const, attachment })),
    ],
  }

  return ctx.tools.register(defineTool({
    name: 'forge_code',
    description: CODE_TOOL_DESCRIPTION,
    parameters: {
      code: { type: 'string', required: true, description: 'Python source to run in the session' },
      reset: { type: 'boolean', description: 'Restart the session of this conversation first: running calls are cancelled and every variable is lost' },
      sandbox_permissions: { type: 'string', enum: ESCALATION_TARGETS, description: 'Wider file access for this code only: the narrowest mode that suffices. The user is asked to approve it' },
      justification: { type: 'string', description: 'Required with sandbox_permissions: one sentence for the user explaining why this exact code needs the wider access. Use the language of the user’s current request.' },
      timeout_ms: { type: 'integer', description: `Time limit for this code in milliseconds (default ${DEFAULT_TIMEOUT_MS})` },
    },
    output,
    presentCall: (args: { code: string }) => ({ card: 'generic', kind: 'execute', title: 'forge_code', rawInput: args.code }),
    async execute(
      args: { code: string; reset?: boolean; sandbox_permissions?: string; justification?: string; timeout_ms?: number },
      exec: ToolRunContext,
    ): Promise<CodeToolResult> {
      const session = exec.agent?.id ?? 'default'
      const timeoutMs = args.timeout_ms ?? DEFAULT_TIMEOUT_MS
      let value: CodeToolResult
      try {
        value = await executeCode(ctx, operations, args, exec, session, timeoutMs)
      } catch (error) {
        const coded = error as { code?: unknown; message?: unknown }
        value = error instanceof ForgeError
          ? { ok: false, code: error.code, text: error.message }
          : typeof coded.code === 'string'
            ? { ok: false, code: coded.code, text: typeof coded.message === 'string' ? coded.message : String(error) }
            : { ok: false, code: 'FORGE_INTERNAL', text: (error as Error).message }
      }
      results.set(`${session}:${exec.callId}`, value)
      return value
    },
    finalizeContent(exec: ToolRunContext, result: ToolExecutionOutcome): ContentBlock[] | undefined {
      const key = `${exec.agent?.id ?? 'default'}:${exec.callId}`
      const value = results.get(key)
      results.delete(key)
      if (result.error?.info?.code !== 'ABORTED' || value === undefined) return undefined
      return output.render(undefined, value)
    },
  }))
}

/**
 * Cancel the calls a conversation left running when its turn is stopped after forge_code has returned; returns the
 * disposer. A stop while the code runs reaches it through its signal.
 */
export function cancelCallsWithTurns(ctx: Context, operations: Pick<ForgeOperations, 'codeCancel'>): () => void {
  interface SessionEvent {
    readonly type: string
    readonly data: { readonly reason?: { readonly kind: string } }
  }
  return ctx.on('session/event', (session: { readonly id: string }, event: SessionEvent) => {
    if (event.type === 'turn/end' && event.data.reason?.kind === 'aborted') void operations.codeCancel(session.id)
  })
}

/** End the Python session of a conversation when DSH disposes its agent; returns the disposer. */
export function endSessionsWithAgents(ctx: Context, operations: Pick<ForgeOperations, 'codeDispose'>): () => void {
  return ctx.on('agent/disposed', ({ agent }: { readonly agent: { readonly id: string } }) => {
    void operations.codeDispose(agent.id)
  })
}
