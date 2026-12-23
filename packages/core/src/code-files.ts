import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let directory: string | undefined
const counts = { output: 0, image: 0 }

/**
 * A new path for something forge_code leaves for the model to read, such as `<tmp>/forge-code-x7k2/output-1.txt`.
 * The directory belongs to this process and only its user can read it. It is made again when it is gone.
 */
export function newCodeFile(kind: 'output' | 'image', extension: string): string {
  if (directory === undefined) directory = mkdtempSync(join(tmpdir(), 'forge-code-'))
  else mkdirSync(directory, { recursive: true, mode: 0o700 })
  counts[kind] += 1
  return join(directory, `${kind}-${counts[kind]}.${extension}`)
}
