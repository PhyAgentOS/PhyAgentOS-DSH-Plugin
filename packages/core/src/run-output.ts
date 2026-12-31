import { appendFileSync, rmSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

import { newCodeFile } from './code-files.js'

/** Longer text goes to a file, and the result carries only its end. */
const MAX_LENGTH = 16000
const TAIL_LENGTH = 2000

/** The text of one run of code. */
export interface RunText {
  /** What was printed, then an uncaught error. Only the last 2000 characters when `outputFile` is present. */
  readonly output: string
  /** Where the whole text is, or why it could not be saved. Present when the text is longer than 16000 characters. */
  readonly outputFile?: { readonly path: string } | { readonly error: string }
}

/**
 * Picks the text of one run out of the output of its process: what lies between two marker lines.
 * Long text is written to a file while it arrives, so that memory never holds more than its end.
 */
export class RunOutput {
  private readonly begin: Buffer
  private readonly end: Buffer
  private readonly decoder = new StringDecoder('utf8')
  private begun = false
  private finished = false
  /** The last bytes read, which may be the first part of a marker. */
  private held: Buffer = Buffer.alloc(0)
  private text = ''
  private file: RunText['outputFile']

  constructor(begin: string, end: string) {
    this.begin = Buffer.from(begin)
    this.end = Buffer.from(end)
  }

  /** The end marker has been read. */
  get ended(): boolean {
    return this.finished
  }

  /** Take the next piece of the process output. */
  feed(chunk: Buffer): void {
    if (this.finished) return
    let data = Buffer.concat([this.held, chunk])
    if (!this.begun) {
      const index = data.indexOf(this.begin)
      if (index === -1) {
        this.held = data.subarray(Math.max(0, data.length - this.begin.length + 1))
        return
      }
      this.begun = true
      data = data.subarray(index + this.begin.length)
    }
    const index = data.indexOf(this.end)
    this.finished = index !== -1
    const length = this.finished ? index : Math.max(0, data.length - this.end.length + 1)
    this.add(this.decoder.write(data.subarray(0, length)))
    this.held = this.finished ? Buffer.alloc(0) : data.subarray(length)
  }

  /** The text of the run, which gets no more output: `error` follows what was printed, on a line of its own. */
  close(error: string | null): RunText {
    if (this.begun) this.add(this.decoder.write(this.held) + this.decoder.end())
    if (error !== null) this.add(this.text === '' || this.text.endsWith('\n') ? error : `\n${error}`)
    return {
      // Cutting the text can leave half of a character at its start.
      output: this.text.toWellFormed(),
      ...(this.file === undefined ? {} : { outputFile: this.file }),
    }
  }

  private add(piece: string): void {
    this.text += piece
    if (this.file === undefined && this.text.length <= MAX_LENGTH) return
    this.save(this.file === undefined ? this.text : piece)
    this.text = this.text.slice(-TAIL_LENGTH)
  }

  private save(piece: string): void {
    if (this.file !== undefined && 'error' in this.file) return
    let path = this.file?.path
    try {
      path ??= newCodeFile('output', 'txt')
      appendFileSync(path, piece)
      this.file = { path }
    } catch (error) {
      this.file = { error: (error as Error).message }
      if (path !== undefined) removeQuietly(path)
    }
  }
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch {
    // The reason the file could not be written is reported already.
  }
}
