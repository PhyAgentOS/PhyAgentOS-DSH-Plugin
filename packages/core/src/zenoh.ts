import { readdir, readFile } from 'node:fs/promises'

/** Reserved Dora 1.x control-plane environment variable toggling Zenoh UDP multicast scouting. */
export const DORA_ZENOH_MULTICAST_ENV = 'DORA_ZENOH_MULTICAST'
/** Dora coordinator address environment variable (loopback when unset). */
export const DORA_COORDINATOR_ADDR_ENV = 'DORA_COORDINATOR_ADDR'

const DISABLED_VALUES = new Set(['off', '0', 'false', 'no'])

/** Snapshot of one running local Forge 2 `dora1 daemon` process. */
export interface LocalDora1DaemonInfo {
  readonly pid: number
  readonly multicastDisabled: boolean
  readonly cmdline: string
}

/** Injectable detector for tests. */
export type LocalDora1DaemonDetector = () => Promise<readonly LocalDora1DaemonInfo[]>

/** True when a `DORA_ZENOH_MULTICAST` value disables Zenoh UDP multicast scouting. */
export function isZenohMulticastDisabledValue(value: string | undefined): boolean {
  if (value === undefined) return false
  return DISABLED_VALUES.has(value.trim().toLowerCase())
}

/**
 * Resolve the effective `DORA_ZENOH_MULTICAST` value for Forge 2 (`dora1`) processes.
 *
 * Precedence: explicit host environment (`DORA_ZENOH_MULTICAST`) > plugin config
 * (`runtime.zenohMulticast`) > safe default `'off'` (prevents LAN multicast cross-talk
 * on shared networks while still allowing coordinator-driven explicit cross-machine peering).
 */
export function resolveZenohMulticastEnv(
  configured: boolean | undefined,
  hostEnv: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = hostEnv[DORA_ZENOH_MULTICAST_ENV]?.trim()
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv
  return configured === true ? 'on' : 'off'
}

/** True when the effective `DORA_ZENOH_MULTICAST` setting leaves multicast scouting enabled. */
export function isZenohMulticastEnabled(
  configured: boolean | undefined,
  hostEnv: NodeJS.ProcessEnv = process.env,
): boolean {
  return !isZenohMulticastDisabledValue(resolveZenohMulticastEnv(configured, hostEnv))
}

/**
 * True when `DORA_COORDINATOR_ADDR` points to a non-loopback host.
 *
 * Used to avoid spawning an isolated local `dora1 up` when the user configured a
 * remote/cross-machine coordinator that is currently unreachable.
 */
export function isRemoteCoordinatorAddr(raw: string | undefined): boolean {
  if (raw === undefined) return false
  const trimmed = raw.trim()
  if (trimmed.length === 0) return false
  const host = extractHost(trimmed).toLowerCase()
  if (host.length === 0) return false
  if (host === 'localhost' || host === '::1' || host === '0.0.0.0' || host === '::') return false
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return false
  return true
}

function extractHost(address: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(address)) {
    try {
      return new URL(address).hostname.replace(/^\[|\]$/g, '')
    } catch {
      // fall through to bare host/port parsing
    }
  }
  if (address.startsWith('[')) {
    const close = address.indexOf(']')
    return close > 1 ? address.slice(1, close) : address
  }
  const firstColon = address.indexOf(':')
  const lastColon = address.lastIndexOf(':')
  if (firstColon > 0 && firstColon === lastColon) {
    return address.slice(0, firstColon)
  }
  return address
}

/**
 * Inspect running local `dora1 daemon` processes on Linux (`/proc`) to detect any
 * pre-existing daemon that was started with Zenoh multicast scouting still enabled.
 *
 * Returns an empty list on non-Linux hosts or when `/proc` is unavailable.
 */
export async function detectLocalDora1Daemons(): Promise<readonly LocalDora1DaemonInfo[]> {
  if (process.platform !== 'linux') return []
  let entries: string[]
  try {
    entries = await readdir('/proc')
  } catch {
    return []
  }
  const daemons: LocalDora1DaemonInfo[] = []
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    let args: string[]
    try {
      const raw = await readFile(`/proc/${name}/cmdline`, 'utf8')
      args = raw.split('\0').filter(part => part.length > 0)
    } catch {
      continue
    }
    if (!isDora1DaemonArgs(args)) continue
    const cmdline = args.join(' ')
    const flagDisabled = args.some(arg =>
      arg === '--zenoh-no-multicast'
      || arg === '--zenoh-connect'
      || arg.startsWith('--zenoh-connect='))
    let envDisabled = false
    if (!flagDisabled) {
      try {
        const rawEnv = await readFile(`/proc/${name}/environ`, 'utf8')
        for (const entry of rawEnv.split('\0')) {
          if (entry.startsWith(`${DORA_ZENOH_MULTICAST_ENV}=`)) {
            envDisabled = isZenohMulticastDisabledValue(entry.slice(DORA_ZENOH_MULTICAST_ENV.length + 1))
            break
          }
        }
      } catch {
        // unreadable environ: conservatively treat as unknown/not-disabled
      }
    }
    daemons.push({
      pid: Number(name),
      multicastDisabled: flagDisabled || envDisabled,
      cmdline,
    })
  }
  return daemons
}

function isDora1DaemonArgs(args: readonly string[]): boolean {
  if (args.length < 2) return false
  const daemonIndex = args.indexOf('daemon')
  if (daemonIndex < 1) return false
  const execTokens = args.slice(0, daemonIndex)
  const isDora1 = execTokens.some(token => /(?:^|\/)dora1(?:\.exe)?$/.test(token) || token.includes('dora1-venv'))
  if (isDora1) return true
  // Generic `dora daemon` from dora 1.x uses `--coordinator-port` (or `--zenoh-*`).
  const isDora = execTokens.some(token => /(?:^|\/)dora(?:\.exe)?$/.test(token))
  if (!isDora) return false
  return args.some(arg =>
    arg === '--coordinator-port'
    || arg.startsWith('--coordinator-port=')
    || arg.startsWith('--zenoh-'))
}

/** Build a human-facing warning for local `dora1 daemon` instances running with multicast enabled. */
export function formatZenohMulticastDaemonWarning(
  multicastDaemons: readonly LocalDora1DaemonInfo[],
  dora1 = 'dora1',
): string {
  const pids = multicastDaemons.map(item => String(item.pid)).join(', ')
  return `local dora1 daemon (pid ${pids}) is running with Zenoh multicast scouting enabled; `
    + `LAN peers may auto-connect and stall dataflows. Restart it with: `
    + `${dora1} destroy && ${DORA_ZENOH_MULTICAST_ENV}=off ${dora1} up`
}
