import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { ForgeError } from './errors.js'
import type { ResultImage } from './images.js'
import { RunOutput, type RunText } from './run-output.js'

const KERNEL_SCRIPT = fileURLToPath(new URL('./kernel.py', import.meta.url))
const READY_TIMEOUT_MS = 15000
/** How long a process may take to exit when asked, and how long its children may keep its output open after that. */
const EXIT_WAIT_MS = 2000
/** How long to wait for a killed process, which can hang in a driver. */
const KILL_WAIT_MS = 5000
/** How long the last output of finished code may take to arrive; code can have closed the standard output. */
const OUTPUT_WAIT_MS = 2000
const MAX_TIMER_MS = 2147483647
const STDERR_TAIL_LENGTH = 2000
const INTERRUPTED: KernelReply = { ok: false, error: { kind: 'interrupted', message: 'the code was stopped' } }

/** A request the code made to the host that did not succeed. */
export interface KernelCallError {
  /** failed → ToolError, unknown → OutcomeUnknown, stopped → ToolStopped, interrupted → KeyboardInterrupt. */
  readonly kind: 'failed' | 'unknown' | 'stopped' | 'interrupted'
  readonly code?: string
  readonly message: string
  readonly retryable?: boolean
  readonly details?: unknown
  readonly skill?: string
  readonly tool?: string
  readonly invocationId?: string
}

/** The host's answer to one request of the running code. */
export type KernelReply = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: KernelCallError }

/** Answers one request of the running code. `signal` aborts when the code is stopped, or ends, while the request is pending. */
export type KernelDispatch = (method: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<KernelReply>

/** How a code kernel starts and talks to its Python session. */
export interface CodeKernelOptions {
  /** Interpreter path, or a function that resolves it when a process starts. */
  readonly python: string | (() => Promise<string>)
  /** Working directory of the process when a run names none; created when missing. */
  readonly cwd: string
  /** Answers the requests of the running code: tool calls, tool listings and started calls. */
  readonly dispatch: KernelDispatch
  /**
   * Called when running code is told to stop (`ended` false), and when the process ends (`ended` true),
   * whether or not code is running. The run returns, and a new process starts, only after the promise settles.
   */
  readonly onStop?: (ended: boolean) => Promise<void>
}

/** Options for one run of code. */
export interface KernelRunOptions {
  /** Start a new process first; all variables are gone. */
  readonly reset?: boolean
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  /** Working directory, used when this run has to start the process; a process that runs already stays where it is. */
  readonly cwd?: string
}

/** What one run of code produced. */
export interface KernelRunResult extends RunText {
  /** The code ran to its end: no uncaught error, no stop, no crash. */
  readonly ok: boolean
  /** The images the code handed over with show(), in order. */
  readonly images: readonly ResultImage[]
  /** Why the code was told to stop; absent when nobody stopped it. */
  readonly interrupted?: 'aborted' | 'timeout'
  /** How the process ended while the code ran: a signal name or `exit code N`. The variables are gone. */
  readonly crashed?: string
  /** The code did not stop in time and was ended together with its process. The variables are gone. */
  readonly killed?: true
  /** How the previous process ended after its last run. Told once; the variables are gone. */
  readonly crashedEarlier?: string
  readonly elapsedMs: number
}

/** What kernel.py sends, one JSON object per line. */
type KernelMessage =
  | { readonly op: 'ready' }
  | { readonly op: 'started'; readonly id: number }
  | CallMessage
  | { readonly op: 'image'; readonly name: string; readonly content_type: string; readonly data: string }
  | { readonly op: 'done'; readonly id: number; readonly error: string | null }

interface CallMessage {
  readonly op: 'call'
  readonly id: number
  readonly method: string
  readonly params: Record<string, unknown>
  /** The main thread of the code waits for this call, not another one. */
  readonly main?: true
  /** The code has noticed the stop: this call belongs to its cleanup. */
  readonly after_stop?: true
}

interface KernelProcess {
  readonly child: ChildProcess
  readonly input: Writable
  readonly marker: string
  /** The process has exited. */
  readonly exited: Promise<void>
  /** The process has exited and all of its output has been read. */
  readonly closed: Promise<void>
}

interface PendingCall {
  readonly id: number
  readonly main: boolean
  readonly controller: AbortController
  readonly answer: Promise<KernelReply>
  /** The code no longer waits for this answer. */
  abandoned: boolean
}

interface ActiveRun {
  readonly id: number
  readonly process: KernelProcess
  readonly startedAt: number
  readonly resolve: (result: KernelRunResult) => void
  readonly output: RunOutput
  readonly images: ResultImage[]
  readonly calls: Set<PendingCall>
  /** The code has begun; before that a signal would not reach it. */
  started: boolean
  /** The code has ended. */
  done: boolean
  error: string | null
  stopReason?: 'aborted' | 'timeout'
  /** A stop is on its way: the calls the code waits for are being cancelled. */
  interrupting: boolean
  /** The main thread has learned of the stop that is on its way. A second interrupt would break off its cleanup. */
  mainInterrupted: boolean
  killed: boolean
  settled: boolean
  timeoutTimer?: NodeJS.Timeout
  killTimer?: NodeJS.Timeout
  outputTimer?: NodeJS.Timeout
}

/** Wait for a promise, but not longer than `ms`; tells whether it settled in time. */
export async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), Math.min(Math.max(ms, 0), MAX_TIMER_MS))
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Call `handle` with every complete line of a stream. A line can be long: an image is one line. */
function onLines(stream: Readable, handle: (line: Buffer) => void): void {
  let parts: Buffer[] = []
  stream.on('data', (chunk: Buffer) => {
    let start = 0
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      const line = Buffer.concat([...parts, chunk.subarray(start, end)])
      parts = []
      start = end + 1
      handle(line)
    }
    if (start < chunk.length) parts.push(chunk.subarray(start))
  })
}

/** One persistent Python process. Runs are queued and executed one at a time. */
export class CodeKernel {
  private readonly options: CodeKernelOptions
  /** How long code may take to end after a stop before its process is killed. */
  private readonly killAfterMs = 60000
  /** Aborted when the session ends. */
  private readonly disposal = new AbortController()
  private queue: Promise<void> = Promise.resolve()
  /** The process in use; null before the first run and once it has ended or was given up. */
  private proc: KernelProcess | null = null
  private active: ActiveRun | null = null
  private nextRun = 1
  /** How the process ended after its last run, until a result has told it. */
  private crashedEarlier: string | undefined
  /** Settles when every onStop call so far has. */
  private stopping: Promise<unknown> = Promise.resolve()

  constructor(options: CodeKernelOptions) {
    this.options = options
  }

  /** Run code in the session, after the code it was given before. */
  run(code: string, options: KernelRunOptions = {}): Promise<KernelRunResult> {
    const result = this.queue.then(() => this.execute(code, options))
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }

  /** End the process without waiting for the running code, and drop queued runs. The object is not used afterwards. */
  async dispose(): Promise<void> {
    this.disposal.abort()
    if (this.active !== null) void this.killRun(this.active)
    await this.queue
    if (this.proc !== null) await this.endProcess(this.proc)
    await this.stopping
  }

  private async execute(code: string, options: KernelRunOptions): Promise<KernelRunResult> {
    const signal = options.signal === undefined
      ? this.disposal.signal
      : AbortSignal.any([this.disposal.signal, options.signal])
    const notRun: KernelRunResult = { ok: false, output: '', images: [], interrupted: 'aborted', elapsedMs: 0 }
    if (signal.aborted) return notRun
    if (options.reset === true) {
      if (this.proc !== null) await this.endProcess(this.proc)
      this.crashedEarlier = undefined
    }
    let proc = this.proc
    if (proc === null) {
      await this.stopping
      const python = await this.findPython(signal)
      if (python === undefined) return notRun
      proc = await this.startProcess(python, options.cwd ?? this.options.cwd)
      this.proc = proc
    }
    if (signal.aborted) return notRun
    const earlier = this.crashedEarlier === undefined ? {} : { crashedEarlier: this.crashedEarlier }
    this.crashedEarlier = undefined
    if (code.trim() === '') return { ok: true, output: '', images: [], ...earlier, elapsedMs: 0 }
    return { ...await this.runCode(proc, code, signal, options.timeoutMs), ...earlier }
  }

  /** The interpreter, or undefined when the run is stopped first: its environment can take minutes to create. */
  private async findPython(signal: AbortSignal): Promise<string | undefined> {
    const { python } = this.options
    if (typeof python === 'string') return python
    let stop!: () => void
    const stopped = new Promise<undefined>(resolve => { stop = () => resolve(undefined) })
    signal.addEventListener('abort', stop)
    try {
      return await Promise.race([python(), stopped])
    } finally {
      signal.removeEventListener('abort', stop)
    }
  }

  private async startProcess(python: string, cwd: string): Promise<KernelProcess> {
    await mkdir(cwd, { recursive: true })
    const child = spawn(python, ['-u', KERNEL_SCRIPT], {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    })
    const [, output, errors, input, messages] = child.stdio as unknown as [null, Readable, Readable, Writable, Readable]
    // A process that dies breaks its pipes; an unhandled stream error would end the host.
    for (const stream of [output, errors, input, messages]) stream.on('error', () => undefined)
    const proc: KernelProcess = {
      child,
      input,
      marker: randomBytes(16).toString('hex'),
      exited: new Promise(resolve => { child.once('exit', () => resolve()) }),
      closed: new Promise(resolve => { child.once('close', () => resolve()) }),
    }
    const ready = Promise.withResolvers<void>()
    let errorText = ''
    errors.on('data', (chunk: Buffer) => { errorText = (errorText + chunk.toString()).slice(-STDERR_TAIL_LENGTH) })
    output.on('data', (chunk: Buffer) => { this.handleOutput(proc, chunk) })
    onLines(messages, line => {
      let message: KernelMessage
      try {
        message = JSON.parse(line.toString()) as KernelMessage
      } catch {
        return
      }
      if (message.op === 'ready') ready.resolve()
      else this.handleMessage(proc, message)
    })
    child.on('error', error => ready.reject(error))
    child.on('exit', (code, signal) => {
      const reason = signal ?? `exit code ${code}`
      ready.reject(new Error(reason))
      const drain = setTimeout(() => {
        for (const stream of [output, errors, input, messages]) stream.destroy()
      }, EXIT_WAIT_MS)
      child.once('close', () => clearTimeout(drain))
      if (this.proc === proc) void this.handleCrash(proc, reason)
    })
    const timer = setTimeout(
      () => ready.reject(new Error(`timed out after ${READY_TIMEOUT_MS / 1000} seconds`)),
      READY_TIMEOUT_MS,
    )
    try {
      await ready.promise
    } catch (error) {
      child.kill('SIGKILL')
      if (child.pid !== undefined) await settlesWithin(proc.closed, KILL_WAIT_MS)
      const reason = errorText.trim() === '' ? (error as Error).message : errorText.trim()
      throw new ForgeError('FORGE_CODE_KERNEL', `the Python session did not start: ${reason}`)
    } finally {
      clearTimeout(timer)
    }
    return proc
  }

  private runCode(
    proc: KernelProcess,
    code: string,
    signal: AbortSignal,
    timeoutMs: number | undefined,
  ): Promise<KernelRunResult> {
    const id = this.nextRun
    this.nextRun += 1
    const { promise, resolve } = Promise.withResolvers<KernelRunResult>()
    const run: ActiveRun = {
      id,
      process: proc,
      startedAt: Date.now(),
      resolve,
      output: new RunOutput(`\x1e${proc.marker} begin ${id}\n`, `\x1e${proc.marker} end ${id}\n`),
      images: [],
      calls: new Set(),
      started: false,
      done: false,
      error: null,
      interrupting: false,
      mainInterrupted: false,
      killed: false,
      settled: false,
    }
    this.active = run
    const stop = (): void => { this.requestStop(run, 'aborted') }
    signal.addEventListener('abort', stop)
    if (timeoutMs !== undefined) {
      run.timeoutTimer = setTimeout(() => { this.requestStop(run, 'timeout') }, Math.min(timeoutMs, MAX_TIMER_MS))
    }
    proc.input.write(`${JSON.stringify({ op: 'exec', id, code, marker: proc.marker })}\n`)
    return promise.finally(() => {
      signal.removeEventListener('abort', stop)
      clearTimeout(run.timeoutTimer)
      clearTimeout(run.killTimer)
      clearTimeout(run.outputTimer)
    })
  }

  private handleOutput(proc: KernelProcess, chunk: Buffer): void {
    const run = this.active
    if (run === null || run.process !== proc) return
    run.output.feed(chunk)
    if (run.done && run.output.ended) void this.finish(run)
  }

  private handleMessage(proc: KernelProcess, message: Exclude<KernelMessage, { op: 'ready' }>): void {
    const run = this.active
    if (run === null || run.process !== proc || run.killed) return
    if (message.op === 'started' && message.id === run.id) {
      run.started = true
      if (run.stopReason !== undefined) void this.interrupt(run)
    } else if (message.op === 'call') {
      this.handleCall(run, message)
    } else if (message.op === 'image' && run.started && !run.done) {
      run.images.push({
        name: message.name,
        contentType: message.content_type,
        data: Buffer.from(message.data, 'base64'),
      })
    } else if (message.op === 'done' && message.id === run.id) {
      run.done = true
      run.error = message.error
      if (run.output.ended) void this.finish(run)
      else run.outputTimer = setTimeout(() => { void this.finish(run) }, OUTPUT_WAIT_MS)
    }
  }

  private handleCall(run: ActiveRun, message: CallMessage): void {
    // Sent before the code noticed the stop: it no longer waits for this call.
    if (run.stopReason !== undefined && message.after_stop !== true) {
      if (message.main === true) run.mainInterrupted = true
      this.reply(run.process, message.id, INTERRUPTED)
      return
    }
    const controller = new AbortController()
    const call: PendingCall = {
      id: message.id,
      main: message.main === true,
      controller,
      answer: this.answer(message, controller.signal),
      abandoned: false,
    }
    run.calls.add(call)
    void call.answer.then(answer => {
      if (call.abandoned) return
      run.calls.delete(call)
      this.reply(run.process, call.id, answer)
    })
  }

  private async answer({ method, params }: CallMessage, signal: AbortSignal): Promise<KernelReply> {
    const source = {
      ...(typeof params['skill'] === 'string' ? { skill: params['skill'] } : {}),
      ...(typeof params['tool'] === 'string' ? { tool: params['tool'] } : {}),
    }
    try {
      const reply = await this.options.dispatch(method, params, signal)
      return reply.ok ? reply : { ok: false, error: { ...source, ...reply.error } }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, error: { kind: 'failed', code: 'FORGE_INTERNAL', message, ...source } }
    }
  }

  private reply(proc: KernelProcess, id: number, reply: KernelReply): void {
    proc.input.write(`${JSON.stringify({ op: 'reply', id, ...reply })}\n`)
  }

  /** Stop the running code. A stop that follows an earlier one also ends the cleanup of the code. */
  private requestStop(run: ActiveRun, reason: 'aborted' | 'timeout'): void {
    if (run.done || run.settled) return
    run.stopReason ??= reason
    clearTimeout(run.timeoutTimer)
    run.killTimer ??= setTimeout(() => { void this.killRun(run) }, this.killAfterMs)
    if (run.started) void this.interrupt(run)
  }

  /** Raise KeyboardInterrupt in the code: at once, or when the tool calls it waits for have ended. */
  private async interrupt(run: ActiveRun): Promise<void> {
    if (run.interrupting) return
    const calls = this.abandonCalls(run)
    const stopped = this.notifyStop(false)
    run.mainInterrupted = calls.some(call => call.main)
    if (calls.length > 0) {
      run.interrupting = true
      await Promise.all([stopped, ...calls.map(call => call.answer)])
      run.interrupting = false
    }
    // The answer to a call interrupts only the thread that waits for it.
    // Not SIGINT: a shell command run with os.system() makes Python miss it.
    if (!run.mainInterrupted) run.process.child.kill('SIGUSR1')
    for (const call of calls) {
      run.calls.delete(call)
      this.reply(run.process, call.id, INTERRUPTED)
    }
  }

  /** End a run that does not stop, or is not waited for, together with its process. */
  private async killRun(run: ActiveRun): Promise<void> {
    if (run.done || run.settled || run.killed) return
    run.killed = true
    this.proc = null
    this.abandonCalls(run)
    void this.notifyStop(true)
    run.process.child.kill('SIGKILL')
    await settlesWithin(run.process.closed, KILL_WAIT_MS)
    await this.finish(run, { killed: true })
  }

  /** The process ended by itself. Running code returns with it; otherwise the next result tells. */
  private async handleCrash(proc: KernelProcess, reason: string): Promise<void> {
    this.proc = null
    void this.notifyStop(true)
    const run = this.active
    if (run === null) {
      this.crashedEarlier = reason
      return
    }
    await proc.closed
    if (run.done) this.crashedEarlier = reason
    await this.finish(run, run.done ? {} : { crashed: reason })
  }

  private async finish(run: ActiveRun, end: Pick<KernelRunResult, 'crashed' | 'killed'> = {}): Promise<void> {
    if (run.settled) return
    run.settled = true
    this.active = null
    const elapsedMs = Date.now() - run.startedAt
    const text = run.output.close(run.error)
    await Promise.all(this.abandonCalls(run).map(call => call.answer))
    await this.stopping
    run.resolve({
      ok: run.done && run.error === null && run.stopReason === undefined,
      ...text,
      images: run.images,
      ...(run.stopReason === undefined ? {} : { interrupted: run.stopReason }),
      ...end,
      elapsedMs,
    })
  }

  /** Abort the calls the code waits for; they end when the host has cancelled them. */
  private abandonCalls(run: ActiveRun): PendingCall[] {
    const calls = [...run.calls]
    for (const call of calls) {
      call.abandoned = true
      call.controller.abort()
    }
    return calls
  }

  private notifyStop(ended: boolean): Promise<void> {
    const hook = this.options.onStop?.(ended).catch(() => undefined) ?? Promise.resolve()
    this.stopping = Promise.all([this.stopping, hook])
    return hook
  }

  /** End the process between two runs: Python exits when its input closes, and is killed when it does not. */
  private async endProcess(proc: KernelProcess): Promise<void> {
    this.proc = null
    void this.notifyStop(true)
    proc.input.end()
    if (!await settlesWithin(proc.exited, EXIT_WAIT_MS)) {
      proc.child.kill('SIGKILL')
      await settlesWithin(proc.exited, KILL_WAIT_MS)
    }
    await this.stopping
  }
}
