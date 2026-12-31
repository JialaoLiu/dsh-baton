// Locating Harness and connecting to its desktop plugin from the MCP server and CLI.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import net from 'node:net'
import { spawn, execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { setting, batonHome, socketEndpoint, hostEndpoints } from '../host/lib/socket.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(HERE, '..')

const MAC_APP = '/Applications/DeepSeek Harness.app'
const MAC_DSH = MAC_APP + '/Contents/Resources/runtime/cli/bin/dsh'

export const config = {
  dshHome: process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
  batonHome: batonHome(),
  harnessRunning,
  launchHarness,
  // Extra --patch overlays, separated by the platform path delimiter.
  extraPatches: (setting('PATCHES') || '').split(path.delimiter).filter(Boolean),
  // Set DSH_BATON_ACCOUNT=0 to use the API-key route instead of the desktop account sign-in.
  useAccount: setting('ACCOUNT') !== '0',
}

export const IS_WIN = process.platform === 'win32'

// The Windows desktop app has no standalone dsh launcher: its CLI is a script
// packed in app.asar, run by the app's own Electron binary in Node mode.
// It installs per user into %LOCALAPPDATA%\Programs by default, but the folder
// can be chosen at install time, so the uninstall entries are read as well.
function winHarnessExe() {
  const dirs = [path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness')]
  for (const hive of ['HKCU', 'HKLM']) {
    try {
      const out = execFileSync('reg', ['query', `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall`, '/s', '/v', 'InstallLocation'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).toString()
      for (const m of out.matchAll(/InstallLocation\s+REG_\w+\s+(.+)/g)) dirs.push(m[1].trim().replace(/^"|"$/g, ''))
    } catch { /* no such key */ }
  }
  return dirs.map((d) => path.join(d, 'DeepSeek Harness.exe')).find((exe) => fs.existsSync(exe))
}
const WIN_DSH_SCRIPT = ['resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js']
const WIN_DSH_LAUNCHER = ['resources', 'runtime', 'cli', 'bin', 'dsh.cmd']

// Electron children have --type. Our Node-mode processes start a script
// (server.mjs, cli.mjs or the packed bin.js), even without a visible window.
export function windowsDesktopProcess(command) {
  const args = command.match(/^\s*"?[^"]*?DeepSeek Harness\.exe"?(?:\s+|$)(.*)$/i)?.[1]
  return args !== undefined && !/(?:^|\s)"?(?:--type[=\s]|-[ep](?:\s|$)|--(?:eval|print)[=\s])|\.[cm]?js"?(?:\s|$)/i.test(args)
}

// Whether the desktop app itself is open. Not by process name: this server and headless runs
// may run on Harness's own binary too. An open app is not started again: on macOS `open -j`
// would hide its window, on Windows a second start brings its window to the front.
async function harnessRunning() {
  try {
    if (process.platform === 'darwin') return execFileSync('/usr/bin/lsappinfo', ['find', 'bundleid=com.deepseek.dsh'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString().trim() !== ''
    if (IS_WIN) {
      const script = `$sid = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
        Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe' AND SessionId=$sid" -Property CommandLine |
          Select-Object -ExpandProperty CommandLine`
      const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, timeout: 5000 })
      return stdout.split(/\r?\n/).some(windowsDesktopProcess)
    }
  } catch { /* unknown: treat as not running */ }
  return false
}

async function launchHarness() {
  // A server running on Harness's bundled Electron inherits Node mode.
  const { ELECTRON_RUN_AS_NODE, ...env } = process.env
  if (process.platform === 'darwin') {
    const open = (...args) => promisify(execFile)('/usr/bin/open', ['-g', '-j', ...args], { env })
    try {
      await open('-b', 'com.deepseek.dsh')
    } catch {
      if (!fs.existsSync(MAC_APP)) return false
      await open(MAC_APP)
    }
    return true
  }
  if (!IS_WIN) return false
  const exe = winHarnessExe()
  if (!exe) return false
  // Through Explorer, as a double-click would: the window shows normally (windowsHide hid it)
  // and Harness gets the user's own environment, not this client's (Claude Code's, Codex's).
  // Explorer's exit code says nothing, so the caller's wait for the plugin decides.
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'), [exe], { detached: true, stdio: 'ignore' })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve(true)
    })
  })
}

export function dshBin() {
  if (process.env.DSH_BIN) return process.env.DSH_BIN
  if (fs.existsSync(MAC_DSH)) return MAC_DSH
  try {
    const hits = execFileSync(IS_WIN ? 'where' : 'which', ['dsh'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).toString().split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    // `where` also lists extensionless shell shims that Windows cannot start; prefer a runnable one.
    const hit = (IS_WIN && hits.find((h) => /\.(exe|cmd|bat)$/i.test(h))) || hits[0]
    if (hit) return hit
  } catch { /* not on PATH */ }
  const exe = IS_WIN && winHarnessExe()
  if (exe) {
    // Harness ≥ 0.2.1 ships its own launcher (the one its "add dsh to PATH" setting
    // exposes); older builds only have the CLI packed in app.asar.
    const launcher = path.join(path.dirname(exe), ...WIN_DSH_LAUNCHER)
    return fs.existsSync(launcher) ? launcher : exe
  }
  throw new Error('DeepSeek Harness CLI not found. Install DeepSeek Harness or set DSH_BIN to the dsh launcher.')
}

// How to start dsh with these arguments: { file, args, options }. On Windows a
// .cmd/.bat launcher needs cmd.exe (Node refuses to spawn it directly), and the
// desktop app's own exe runs the packed CLI script with ELECTRON_RUN_AS_NODE=1.
export function dshCommand(args, bin = dshBin(), platform = process.platform) {
  if (platform !== 'win32') return { file: bin, args, options: {} }
  if (/\.(cmd|bat)$/i.test(bin)) {
    const quote = (a) => (/[\s"&|<>^()%!]/.test(a) || a === '' ? `"${a.replace(/"/g, '""')}"` : a)
    const line = [bin, ...args].map(quote).join(' ')
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } }
  }
  if (/DeepSeek Harness\.exe$/i.test(bin)) {
    return { file: bin, args: [path.join(path.dirname(bin), ...WIN_DSH_SCRIPT), ...args], options: { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } } }
  }
  return { file: bin, args, options: {} }
}

// Stop a process. On Windows the dsh we started may be cmd.exe or Electron with
// children of its own, so the whole tree of that one pid is ended.
export function stopProcess(pid) {
  if (!IS_WIN) return process.kill(pid, 'SIGTERM')
  execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
}

// Expand `~`, resolve, and follow symlinks when the path exists, so the same
// folder always compares equal (on macOS /tmp is a link to /private/tmp).
export function normalizePath(p) {
  const abs = path.resolve(p.replace(/^~(?=$|[\\/])/, os.homedir()))
  try { return fs.realpathSync.native(abs) } catch { return abs }
}

export function patchArgs() {
  const patches = []
  if (config.useAccount) patches.push(path.join(ROOT, 'patches', 'account.patch.yml'))
  patches.push(...config.extraPatches)
  return patches.flatMap((p) => ['--patch', p])
}

// ---------------------------------------------------------------------------
// Host plugin (dsh-baton-host) running inside the Harness desktop app / `dsh web`.
// Preferred backend: prompts go through the host's own session controller, so
// they work on any session and show up live in the Harness UI.

// The socket helpers are shared with the host plugin, so the two always agree.
export { socketEndpoint, setting }
export const hostSocket = () => hostEndpoints()[0]

// Tries each endpoint in turn: a host plugin from before the rename listens on the old
// pipe name on Windows until Harness restarts.
export async function hostCall(method, params, options) {
  options?.signal?.throwIfAborted()
  const endpoints = hostEndpoints()
  for (let i = 0; ; i++) {
    try {
      return await hostCallAt(endpoints[i], method, params, options)
    } catch (e) {
      // Refused the pipe (a sandboxed terminal): a call that changes nothing goes through a file.
      if (['EPERM', 'EACCES'].includes(e?.code) && FILE_METHODS.has(method)) {
        try { return await hostCallByFile(method, params, options) } catch (f) { if (f.noFileHost) throw e; throw f }
      }
      if (!e.hostDown || i === endpoints.length - 1) throw e
    }
  }
}

// --- calls through a file -------------------------------------------------------
// For a process that may not open Harness's pipe but may read and write <baton home>
// (Antigravity's sandboxed terminal on Windows): the call goes in rpc/<id>.req.json; the
// plugin takes it (rpc/<id>.work, touched while the call runs) and answers in rpc/<id>.res.json.
// Only ping, status, wait and follow: a waiter in a sandbox follows a run and its Harness goal
// in the background. A plugin from before 0.6.23 takes no request: noFileHost, and the caller
// does what it did before (the run record, or dsh_wait).
const FILE_METHODS = new Set(['ping', 'status', 'wait', 'follow'])
const FILE_CLAIM_MS = Number(process.env.DSH_BATON_RPC_CLAIM_MS) || 5000
const FILE_STALE_MS = Number(process.env.DSH_BATON_RPC_STALE_MS) || 20_000
const exists = (f) => { try { fs.statSync(f); return true } catch { return false } }

async function hostCallByFile(method, params = {}, { timeoutMs = 15000 } = {}) {
  const dir = path.join(batonHome(), 'rpc')
  const deadline = timeoutMs ? Date.now() + timeoutMs : Infinity
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  for (let attempt = 0; ; attempt++) {
    const id = crypto.randomUUID()
    const req = path.join(dir, `${id}.req.json`), work = path.join(dir, `${id}.work`), res = path.join(dir, `${id}.res.json`)
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(`${req}.tmp`, JSON.stringify({ method, params }), { mode: 0o600 })
      fs.renameSync(`${req}.tmp`, req)
    } catch (e) {
      try { fs.rmSync(`${req}.tmp`, { force: true }) } catch { /* not there */ }
      throw Object.assign(new Error(`dsh-baton may not write ${dir} either (${e.code ?? e.message})`), { noFileHost: true })
    }
    const sent = Date.now()
    let lost = false
    for (;;) {
      if (exists(res)) {
        let reply
        try { reply = JSON.parse(fs.readFileSync(res, 'utf8')) } catch { await sleep(100); continue } // still being renamed in
        fs.rmSync(res, { force: true })
        if (reply.error) throw new Error(String(reply.error))
        return reply.result
      }
      if (exists(req)) {
        // Nobody took it: no plugin answers files (older than 0.6.23, or Harness closed).
        if (Date.now() - sent > FILE_CLAIM_MS) {
          fs.rmSync(req, { force: true })
          throw Object.assign(new Error('dsh-baton-host took no file request'), { noFileHost: true })
        }
      } else if (!exists(work)) {
        if (exists(res)) continue
        lost = true // taken, then neither answered nor still at work: the plugin went away
      } else {
        let beat = Date.now()
        try { beat = fs.statSync(work).mtimeMs } catch { /* just finished */ }
        if (Date.now() - beat > FILE_STALE_MS) lost = true
      }
      if (lost) break
      if (Date.now() > deadline) {
        const untaken = exists(req)
        for (const f of [req, res]) fs.rmSync(f, { force: true })
        if (untaken) throw Object.assign(new Error('dsh-baton-host took no file request'), { noFileHost: true })
        throw new Error(`dsh-baton-host did not answer ${method} in time`)
      }
      await sleep(300)
    }
    // The plugin went away mid-call (reloaded or updated): ask again once one answers.
    if (attempt >= 5 || Date.now() > deadline) throw Object.assign(new Error(`dsh-baton-host went away while answering ${method}`), { hostClosed: true })
    await sleep(2000)
  }
}

function hostCallAt(endpoint, method, params = {}, { timeoutMs = 15000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const conn = net.connect(endpoint)
    let buf = ''
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      conn.destroy()
      error ? reject(error) : resolve(value)
    }
    const timer = timeoutMs ? setTimeout(() => finish(new Error(`dsh-baton-host did not answer ${method} in time`)), timeoutMs) : null
    conn.setEncoding('utf8')
    conn.on('connect', () => {
      if (signal?.aborted) return finish(signal.reason)
      conn.write(JSON.stringify({ id: 1, method, params }) + '\n')
    })
    conn.on('data', (chunk) => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl === -1) return
      let msg
      try { msg = JSON.parse(buf.slice(0, nl)) } catch { msg = null }
      if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return finish(new Error(`dsh-baton-host sent an unreadable reply to ${method}`))
      msg.error ? finish(new Error(String(msg.error))) : finish(null, msg.result)
    })
    // Refused rather than absent: Harness is running but this process may not open its pipe or
    // socket (Antigravity's sandboxed terminal on Windows). Waiting for Harness to come back
    // would never end, so it fails at once and says what to use instead.
    conn.on('error', (e) => finish(['EPERM', 'EACCES'].includes(e.code)
      ? Object.assign(new Error(`dsh-baton may not connect to Harness from here (${e.code} on ${endpoint}): this process is not allowed to, as in a sandboxed terminal. Use the dsh_* tools instead (dsh_wait, dsh_status).`), { code: e.code })
      : Object.assign(e, { hostDown: true })))
    // Harness quitting closes the connection mid-call: marked so a wait can wait for it to come back.
    conn.on('close', () => finish(Object.assign(new Error(`dsh-baton-host closed the connection before answering ${method}`), { hostClosed: true })))
  })
}

export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version

// The plugin version from the last successful ping.
export let hostVersion = null
export let hostFeatures = []

// A permission refusal belongs to this probe, even when a concurrent wait also pings.
async function pingHost(timeoutMs = 2000) {
  try {
    const pong = await hostCall('ping', {}, { timeoutMs })
    hostVersion = pong?.version ?? null
    hostFeatures = Array.isArray(pong?.features) ? pong.features : []
    return true
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error?.code)) throw error
    return false
  }
}

export async function hostAvailable() {
  return pingHost().catch(() => false)
}

const OPT_IN = 'Nothing was sent. To run without the app, explicitly set DSH_BATON_BACKEND=headless.'
let connecting

async function connectHost() {
  if (await pingHost()) return true
  const seconds = Number(setting('LAUNCH_WAIT_S') || 60)
  const waitMs = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 60000
  if (!waitMs) throw new Error(`dsh-baton-host is not reachable. Automatic launch is disabled (DSH_BATON_LAUNCH_WAIT_S=0). Open DeepSeek Harness and enable dsh-baton-host in Plugins. ${OPT_IN}`)

  // Only callers still waiting share a launch. After a successful ping the
  // app may quit at any time, even before the previous deadline.
  const alreadyOpen = await config.harnessRunning()
  if (!alreadyOpen) {
    let started
    try { started = await config.launchHarness() } catch { started = false }
    if (!started) throw new Error(`DeepSeek Harness could not be started. Open it and enable dsh-baton-host in Plugins. ${OPT_IN}`)
  }
  const launchUntil = Date.now() + (alreadyOpen ? Math.min(waitMs, 15000) : waitMs)
  while (Date.now() < launchUntil) {
    if (await pingHost(Math.max(1, Math.min(2000, launchUntil - Date.now())))) return true
    const remaining = launchUntil - Date.now()
    if (remaining > 0) await sleep(Math.min(500, waitMs / 5, remaining))
  }
  throw new Error(`DeepSeek Harness ${alreadyOpen ? 'is open' : 'started'}, but the dsh-baton-host plugin did not answer. It may be switched off in Plugins. ${OPT_IN}`)
}

// Only explicit headless mode may return false. Waits, status and session reads
// observe existing work, so closing Harness must leave it closed.
export async function useHost({ launch = true, offline = false, signal } = {}) {
  signal?.throwIfAborted()
  if (setting('BACKEND') === 'headless') return false
  if (!launch) {
    if (await pingHost()) return true
    // Saved sessions are read from disk with Harness closed (offline: free, no model runs),
    // as before; only an explicit host setting refuses. Other reads report the outage.
    if (offline && setting('BACKEND') !== 'host') return false
    throw Object.assign(new Error('dsh-baton-host is not reachable. Open DeepSeek Harness and enable dsh-baton-host in Plugins.'), { hostDown: true })
  }
  connecting ??= connectHost().finally(() => { connecting = null })
  await connecting
  signal?.throwIfAborted()
  return true
}

export const hostVersionSeen = () => hostVersion

// The plugin and the MCP server update separately (Harness and npx), so they can drift.
// A different major.minor gets a note asking to update the older side to the newer side's
// exact version; patch releases mix. Not @latest: on a pre-release that would go back a version
// (and Harness resolves a tag such as @next to a broken tarball, so the plugin needs the number).
const minorOf = (v) => String(v).split('.').slice(0, 2).join('.')
const parts = (v) => String(v).split('-')[0].split('.').map(Number)
const older = (a, b) => { const x = parts(a), y = parts(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]; return false }
export function versionWarning(plugin = hostVersion, server = VERSION) {
  if (!plugin || minorOf(plugin) === minorOf(server)) return null
  const fix = older(plugin, server)
    ? `Update the plugin in Harness: Plugins → dsh-baton-host → Uninstall, then Add plugin → dsh-baton-host@${server}.`
    : `Update the server: quit and reopen Harness (the plugin installs its own version), or run \`npx -y dsh-baton-mcp@${plugin} setup\`.`
  return `The Harness plugin dsh-baton-host is ${plugin} but this MCP server is ${server}. ${fix}`
}

// Who a relayed message is from, shown on it in the Harness chat: DSH_BATON_SENDER if set,
// else the MCP client's name (claude-code, claude-ai → claude; codex-mcp-client → codex;
// antigravity-client → antigravity, whichever model the Antigravity conversation runs).
export function senderOf(clientName = setting('SENDER')) {
  const n = String(clientName ?? '').toLowerCase()
  if (n.includes('antigravity')) return 'antigravity'
  if (n.includes('claude')) return 'claude'
  if (n.includes('codex')) return 'codex'
  const slug = n.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  return slug || undefined
}

export const isHostRun = (runId) => typeof runId === 'string' && runId.startsWith('hrun-')
