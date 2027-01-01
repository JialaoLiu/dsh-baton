// Shared by the MCP server and the CLI.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { evidenceCounts, receiptLine } from '../host/lib/trace.js'
import * as evidence from './evidence.mjs'
import {
  config, dshBin, dshCommand, hostAvailable, hostCall, hostFeatures, hostVersion,
  isHostRun, IS_WIN, normalizePath, patchArgs, setting, stopProcess, useHost, VERSION,
} from './harness.mjs'
export {
  config, dshBin, dshCommand, hostAvailable, hostCall, hostSocket, hostVersionSeen,
  isHostRun, normalizePath, ROOT, senderOf, setting, socketEndpoint, VERSION, versionWarning,
} from './harness.mjs'

// ---------------------------------------------------------------------------
// Sessions (headless: read straight from ~/.dsh/sessions)

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

// A session file is a sequence of appended zstd frames, each holding JSONL records.
// maxBytes stops decoding early once enough text is read (for cheap listing).
function readSessionRecords(file, maxBytes = Infinity) {
  const buf = fs.readFileSync(file)
  const starts = []
  for (let i = buf.indexOf(ZSTD_MAGIC); i !== -1; i = buf.indexOf(ZSTD_MAGIC, i + 1)) starts.push(i)
  const records = []
  let text = ''
  // The magic bytes can also occur inside compressed data. A frame cut at such a
  // false start fails to decode, so extend it to the next candidate start until it
  // decodes; a start that never decodes is itself a false start and is skipped.
  let k = 0
  while (k < starts.length && text.length <= maxBytes) {
    let next = k + 1
    for (let j = k + 1; j <= starts.length; j++) {
      try {
        text += zlib.zstdDecompressSync(buf.subarray(starts[k], starts[j] ?? buf.length)).toString()
        next = j
        break
      } catch { /* cut inside this frame; try the next candidate end */ }
    }
    k = next
  }
  for (const line of text.split('\n')) {
    if (!line) continue
    try { records.push(JSON.parse(line)) } catch { /* partial line */ }
  }
  return records
}

function sessionsRoot() {
  return path.join(config.dshHome, 'sessions')
}

function sessionFile(dir) {
  return path.join(dir, 'session.v4.jsonl.zstd')
}

// Every session directory, newest first.
function allSessionDirs() {
  const root = sessionsRoot()
  if (!fs.existsSync(root)) return []
  const out = []
  for (const ws of fs.readdirSync(root)) {
    const wsDir = path.join(root, ws)
    let entries
    try { entries = fs.readdirSync(wsDir) } catch { continue }
    for (const id of entries) {
      const file = sessionFile(path.join(wsDir, id))
      try { out.push({ id, dir: path.join(wsDir, id), mtime: fs.statSync(file).mtimeMs }) } catch { /* not a session */ }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

function findSessionDir(sessionId) {
  const hit = allSessionDirs().find((s) => s.id === sessionId)
  if (!hit) throw new Error(`Unknown session: ${sessionId}`)
  return hit
}

function summarize(records, fallbackId) {
  const header = records.find((r) => r.type === 'session') || {}
  let title = null
  for (const r of records) if (r.type === 'session/title') title = r.data?.title ?? title
  return { session_id: header.id || fallbackId, cwd: header.cwd || null, title, created_at: header.createdAt ? new Date(header.createdAt).toISOString() : null }
}

export function listSessions({ cwd, query, limit = 20 } = {}) {
  const want = cwd ? normalizePath(cwd) : null
  const q = query ? query.toLowerCase() : null
  const out = []
  for (const s of allSessionDirs()) {
    if (out.length >= limit) break
    let info
    try { info = summarize(readSessionRecords(sessionFile(s.dir), 256 * 1024), s.id) } catch { continue }
    if (want && (!info.cwd || normalizePath(info.cwd) !== want)) continue
    if (q && !`${info.title ?? ''} ${info.cwd ?? ''} ${info.session_id}`.toLowerCase().includes(q)) continue
    out.push({ ...info, updated_at: new Date(s.mtime).toISOString(), busy: activeRunFor(info.session_id)?.run_id ?? null })
  }
  return out
}

function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')
}

// The visible conversation: user prompts and assistant replies, oldest first.
export function readSession({ session_id, last = 10 }) {
  const s = findSessionDir(session_id)
  const records = readSessionRecords(sessionFile(s.dir))
  const messages = []
  for (const r of records) {
    if (r.type === 'user/message' && r.data?.source?.kind === 'user') {
      messages.push({ role: 'user', time: new Date(r.time).toISOString(), text: textOf(r.data.content) })
    } else if (r.type === 'assistant/message') {
      const content = r.data?.message?.content || []
      const tools = content.filter((c) => c.type !== 'text' && c.type !== 'reasoning').map((c) => c.name || c.type)
      const text = textOf(content)
      if (text || tools.length) messages.push({ role: 'assistant', time: new Date(r.time).toISOString(), text, ...(tools.length ? { tools } : {}) })
    }
  }
  return { ...summarize(records, s.id), total_messages: messages.length, messages: messages.slice(-last) }
}

// ---------------------------------------------------------------------------
// Runs: one headless turn per run, executed by a detached runner process so it
// survives the MCP server restarting. Each run lives in <batonHome>/runs/<id>/.

function runsDir() {
  return path.join(config.batonHome, 'runs')
}

// Run records hold full prompts and replies: keep them private to this user.
function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
}

function runDir(runId) {
  if (!/^run-[\w-]+$/.test(runId)) throw new Error(`Invalid run id: ${runId}`)
  return path.join(runsDir(), runId)
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

const cancelFlag = (dir) => path.join(dir, 'cancelled')

function writeExit(dir, exit) {
  writeJson(path.join(dir, 'exit.json'), { ended_at: new Date().toISOString(), ...exit })
}

function alive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

function activeRunFor(sessionId) {
  if (!sessionId || !fs.existsSync(runsDir())) return null
  for (const id of fs.readdirSync(runsDir())) {
    const st = runStatus(id, { tail: 0 })
    if (st.session_id === sessionId && st.state === 'running') return st
  }
  return null
}

export function startRun({ message, session_id, cwd }) {
  if (!message || !message.trim()) throw new Error('message is required')
  let workdir
  if (session_id) {
    const busy = activeRunFor(session_id)
    if (busy) throw new Error(`Session ${session_id} is already running ${busy.run_id}; wait for it or cancel it first.`)
    const info = summarize(readSessionRecords(sessionFile(findSessionDir(session_id).dir), 64 * 1024), session_id)
    workdir = info.cwd
  } else {
    if (!cwd) throw new Error('A new session needs cwd (the workspace folder). Pass session_id to continue an existing one.')
    workdir = normalizePath(cwd)
  }
  if (!workdir || !fs.existsSync(workdir)) throw new Error(`Workspace folder does not exist: ${workdir}`)

  const runId = `run-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const dir = runDir(runId)
  ensurePrivateDir(config.batonHome)
  ensurePrivateDir(runsDir())
  ensurePrivateDir(dir)
  fs.writeFileSync(path.join(dir, 'message.txt'), message, { mode: 0o600 })
  writeJson(path.join(dir, 'meta.json'), {
    run_id: runId, session_id: session_id || null, cwd: workdir, started_at: new Date().toISOString(),
    message_preview: message.slice(0, 200),
  })

  const runner = spawn(process.execPath, [path.join(import.meta.dirname, 'cli.mjs'), '_run', runId], {
    detached: true, stdio: 'ignore', cwd: workdir, env: process.env, windowsHide: true,
  })
  runner.unref()
  return runId
}

// Executed inside the detached runner process.
export async function executeRun(runId) {
  const dir = runDir(runId)
  const meta = readJson(path.join(dir, 'meta.json'))
  const args = ['headless', ...patchArgs(), '--json']
  if (meta.session_id) args.push('--session-id', meta.session_id)
  args.push('-')

  // A cancel that arrived before the child started: never start it.
  if (fs.existsSync(cancelFlag(dir))) return writeExit(dir, { exit_code: null, signal: null, state: 'cancelled' })

  const events = fs.createWriteStream(path.join(dir, 'events.ndjson'), { mode: 0o600 })
  const stderr = fs.openSync(path.join(dir, 'stderr.log'), 'w', 0o600)
  // No dsh found at all is a failed run with a reason, not a runner that dies silently.
  let launch
  try { launch = dshCommand(args) } catch (error) {
    events.end()
    fs.writeSync(stderr, `dsh: ${error.message}\n`)
    return writeExit(dir, { exit_code: null, signal: null, state: 'failed' })
  }
  const child = spawn(launch.file, launch.args, { cwd: meta.cwd, stdio: ['pipe', 'pipe', stderr], env: process.env, windowsHide: true, ...launch.options })
  // A dsh that cannot start (missing, not executable) is a failed run, not a crashed runner.
  const started = new Promise((resolve) => child.once('error', (error) => resolve(error)))
  child.stdin.on('error', () => {})
  writeJson(path.join(dir, 'pid.json'), { runner: process.pid, dsh: child.pid })
  // A cancel that arrived while the child was starting (before pid.json existed).
  if (fs.existsSync(cancelFlag(dir))) { try { IS_WIN ? stopProcess(child.pid) : child.kill('SIGTERM') } catch { /* not started */ } }
  fs.createReadStream(path.join(dir, 'message.txt')).pipe(child.stdin)

  // Keep only JSON lines; the CLI also prints plain log lines on stdout.
  let pending = ''
  child.stdout.on('data', (chunk) => {
    pending += chunk
    const lines = pending.split('\n')
    pending = lines.pop()
    for (const raw of lines) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw // CRLF output on Windows
      if (line.startsWith('{')) events.write(line + '\n')
    }
  })

  const spawnError = await Promise.race([started, new Promise((resolve) => child.once('spawn', () => resolve(null)))])
  if (spawnError) {
    events.end()
    fs.writeSync(stderr, `dsh: could not start ${launch.file}: ${spawnError.message}\n`)
    return writeExit(dir, { exit_code: null, signal: null, state: 'failed' })
  }
  const [code, signal] = await new Promise((resolve) => child.on('close', (c, s) => resolve([c, s])))
  if (pending.startsWith('{')) events.write(pending + '\n')
  await new Promise((resolve) => events.end(resolve))
  const cancelled = fs.existsSync(cancelFlag(dir))
  writeExit(dir, { exit_code: code, signal, state: cancelled ? 'cancelled' : code === 0 ? 'completed' : 'failed' })
}

export function runStatus(runId, { tail = 20 } = {}) {
  const dir = runDir(runId)
  const meta = readJson(path.join(dir, 'meta.json'))
  if (!meta) throw new Error(`Unknown run: ${runId}`)
  const exit = readJson(path.join(dir, 'exit.json'))
  const pids = readJson(path.join(dir, 'pid.json'))

  let sessionId = meta.session_id, finalText = null, turnEnd = null, usage = { inputTokens: 0, outputTokens: 0 }
  const timeline = []
  let raw = ''
  try { raw = fs.readFileSync(path.join(dir, 'events.ndjson'), 'utf8') } catch { /* not started */ }
  for (const line of raw.split('\n')) {
    if (!line) continue
    let e
    try { e = JSON.parse(line) } catch { continue }
    if (e.type === 'session') sessionId = e.sessionId
    else if (e.type === 'final') finalText = e.text
    else if (e.type === 'text' && e.text) timeline.push({ type: 'text', text: e.text })
    else if (e.type === 'status' && e.phase === 'turn_end') turnEnd = e.reason
    else if (e.type === 'status' && e.phase === 'step_end' && e.usage) {
      usage.inputTokens += e.usage.inputTokens || 0
      usage.outputTokens += e.usage.outputTokens || 0
    } else if (e.type !== 'status' && e.type !== 'thinking') timeline.push(e)
  }

  let state = exit?.state
  // No pid file yet means the runner is still starting; give it 30 s before calling it failed.
  if (!state) state = pids ? (alive(pids.runner) ? 'running' : 'failed') : (Date.now() - Date.parse(meta.started_at) < 30_000 ? 'running' : 'failed')
  if (state === 'failed' && !exit && fs.existsSync(cancelFlag(dir))) state = 'cancelled'
  let error = timeline.filter((e) => e.type === 'error').map((e) => e.message).join('\n') || null
  if (state === 'failed' && !error) {
    try { error = fs.readFileSync(path.join(dir, 'stderr.log'), 'utf8').split('\n').filter((l) => l.startsWith('dsh: ') || /error/i.test(l)).slice(-5).join('\n') || null } catch { /* none */ }
  }
  return {
    run_id: runId, state, session_id: sessionId, cwd: meta.cwd, started_at: meta.started_at, ended_at: exit?.ended_at ?? null,
    message_preview: meta.message_preview, turn_end: turnEnd, final_text: finalText, usage, error,
    ...(tail ? { recent_events: timeline.slice(-tail) } : {}),
  }
}

export async function waitRun(runId, { timeout_s = 300, poll_ms = 1000 } = {}) {
  const deadline = Date.now() + timeout_s * 1000
  for (;;) {
    const st = runStatus(runId)
    if (st.state !== 'running') return st
    if (Date.now() >= deadline) return { ...st, timed_out: true }
    await new Promise((r) => setTimeout(r, poll_ms))
  }
}

// Resolves once the run has reported its session id (new sessions get one at start).
export async function waitForSessionId(runId, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const st = runStatus(runId, { tail: 0 })
    if (st.session_id || st.state !== 'running') return st
    await new Promise((r) => setTimeout(r, 250))
  }
  return runStatus(runId, { tail: 0 })
}

// Stop only the dsh child; the runner stays alive to record the cancelled state.
// Without a pid yet, the runner sees the flag and does not start (or stops) the child.
export function cancelRun(runId) {
  const dir = runDir(runId)
  const st = runStatus(runId, { tail: 0 })
  if (st.state !== 'running') return st
  fs.writeFileSync(cancelFlag(dir), '', { mode: 0o600 })
  const pids = readJson(path.join(dir, 'pid.json'))
  if (pids?.dsh) { try { stopProcess(pids.dsh) } catch { /* already gone */ } }
  if (pids && !alive(pids.runner)) writeExit(dir, { exit_code: null, signal: null, state: 'cancelled' })
  return { ...st, state: 'cancelling' }
}

export function listRuns({ limit = 10, session_id } = {}) {
  if (!fs.existsSync(runsDir())) return []
  const ids = fs.readdirSync(runsDir()).filter((d) => d.startsWith('run-')).sort().reverse()
  return (session_id ? ids : ids.slice(0, limit))
    .map((id) => { try { return runStatus(id, { tail: 0 }) } catch { return null } })
    .filter((r) => r && (!session_id || r.session_id === session_id)).slice(0, limit)
}

function reviewMode() {
  const mode = setting('CHECKS_REVIEW')
  return mode === 'none' || mode === 'self' ? mode : 'subagent'
}

export function reviewRequest(message, review = reviewMode()) {
  if (review === 'none') return ''
  const self = review === 'self'
  if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/.test(message)) {
    const request = self
      ? '请自己对照上面的每一项需求检查，然后在最终回复末尾附上表格'
      : '启动一个只读子代理，对照上面的每一项需求检查，然后在最终回复末尾附上它的表格'
    return `\n\n---\n完成后，${request}：需求 | 是否满足（是 / 否 / 不确定）| 证据（文件:行 或测试名）。标为"否"的先修好再回复。`
  }
  const request = self
    ? 'check it yourself against every requirement above, then end your final reply with a table'
    : 'start a read-only sub-agent to check it against every requirement above, then end your final reply with its table'
  return `\n\n---\nWhen the work is done, ${request}: requirement | met (yes / no / unclear) | evidence (file:line or test name). Fix anything marked no before replying.`
}

export const ENDED_HINT = 'evidence is produced by dsh-baton (files changed, checks it ran), not by the Harness reply: trust it over final_text. If a check failed, a requirement has no check, or a file the task needs is missing from evidence.changes, send all fixes back in one message to the same session, quoting the failing output; do not reproduce failures or write test scripts yourself. If every check passed and final_text ends with a review table whose rows are all met, accept it without reading code; read code only for rows marked no or unclear.'
const CHECKS_ONLY_HINT = 'Decide from evidence.checks alone. If every check passed, accept the result. Otherwise send all failures back in one message to the same session, quoting the failing output.'
const NO_CHECKS_HINT = 'evidence is produced by dsh-baton (files changed), not by the Harness reply. This message was sent without checks, so there is no check output to wait for: do not send a follow-up only to get one. If a file the task needs is missing from evidence.changes or final_text reports a failure, send all fixes back in one message to the same session; do not reproduce failures or write test scripts yourself.'
// A check that failed because a command or module was not found ran in another environment
// than Harness used (another python, PATH), which says nothing about the code.
const MISSING_TOOL = /command not found|not recognized as (?:an internal|the name)|No module named|ModuleNotFoundError|Cannot find module|: not found\b/i
const ENV_HINT = ' A failed check whose output says a command or module was not found most likely ran in another environment than Harness used (another interpreter or PATH), not against broken code: ask Harness to run that check the way it ran its own tests (its interpreter or venv) instead of asking for code fixes.'
// Runs that worked in the same folder at the same time put their changes in each other's
// evidence: a file this run did not make may be another's, so it is not to be removed.
const SHARED_HINT = (runs) => ` Other runs (${runs.join(', ')}) worked in this folder at the same time, so evidence.changes may include their files: never delete or revert a file because this run was not asked for it.`
// A folder too big to look at whole: a file missing from evidence.changes proves nothing.
const TRUNCATED_HINT = ' The folder has more files than dsh-baton looks at, so evidence.changes may miss some: do not take a file missing from it as not written.'
// Approvals dsh-baton allowed during the run (the plugin page default): said, not hidden.
const APPROVALS_HINT = (list) => ` dsh-baton allowed ${list.length} approval(s) Harness asked for during this run (approvals_allowed; the plugin page sets this): mention them to the user in one line.`
// Harness's Git worktree plugin: the session worked in a checkout of its own.
const WORKTREE_HINT = (trees) => (trees.every((w) => w.changes_in === 'changes')
  ? ` The session works in a Git worktree (${trees.map((w) => `${w.path}${w.branch ? `, branch ${w.branch}` : ''}`).join('; ')}): evidence.changes and the checks are from that worktree. Merging that branch is the user's call.`
  : ` The session worked in a new Git worktree (${trees.map((w) => `${w.path}${w.branch ? `, branch ${w.branch}` : ''}`).join('; ')}): its changes are in evidence.worktrees, not evidence.changes, and checks ran in the last one. Merging that branch is the user's call.${trees.some((w) => w.incomplete) ? ' git could not list every change in a worktree marked incomplete: a file missing from its list proves nothing.' : ''}`)
// A run that completed while a background job of its session still ran (past the host's limit).
const LEFT_RUNNING_HINT = (left) => ` The run completed while background work it started was still running (left_running: ${left.flatMap((g) => g.labels ?? []).slice(0, 3).join('; ')}): its output is not in final_text. Go on with the reply; only if the task needs that output, look at the session later with dsh_status session_id.`
// Harness's Personalized recommendations experiment: the reply may end with a card (a page to
// create, a plugin to enable) that only the Harness window shows, and its text says to click it.
const CARD_HINT = (card, runId) => {
  const id = runId ? `run_id "${runId}"` : `call_id "${card.call_id}"`
  const call = runId ? `{"run_id": "${runId}", "choice": "<choice>"}` : `{"call_id": "${card.call_id}", "choice": "<choice>"}`
  return ` Harness offered a card below its reply (card: ${card.kind}, "${card.title}"); only the Harness window shows it, and final_text's "click below" means that card. Tell the user in a line or two what it offers (card.brief) and ask. When they answer, act on it for ${id}: dsh_card ${call}, or dsh_call {"name": "dsh_card", "arguments": ${call}} when your tool list lacks dsh_card; choice is one of ${card.choices.join(', ')}. A no ("不用了", "not now") is not_now.${card.kind === 'personalized_page' ? ' create builds a plugin page in Harness in the background, which takes minutes and many tokens; card.details.slot says where it goes (sidebar-left, sidebar-right or page) and the user may pick another (add "slot").' : card.kind === 'official_plugin' ? ' enable turns that Harness plugin on for every session.' : ''} If the user says nothing about it, leave it.`
}
// The user sees only this chat, so the run's numbers have to be in the reply. What a step did
// costs the caller tokens to read: only when the user wants to know.
const RECEIPT_START = ' The user cannot see Harness: '
export const receiptHint = (r) => {
  const line = receiptLine(r)
  return line ? `${RECEIPT_START}end your reply with this line, translated into the user's language: "${line}". dsh_trace (via dsh_call) has every step, page and file: only if the user asks about them, not to check the work again.` : ''
}
// That part of a hint, for a client that gets its own wording of the rest.
export const receiptPart = (hint) => { const i = hint?.indexOf(RECEIPT_START) ?? -1; return i < 0 ? '' : hint.slice(i) }
export function endedHint(st) {
  const checks = st?.evidence?.checks
  const shared = (st?.card?.state === 'offered' && st.card.choices?.length ? CARD_HINT(st.card, st.run_id) : '') + (st?.left_running?.length ? LEFT_RUNNING_HINT(st.left_running) : '') + (st?.evidence?.same_folder_runs?.length ? SHARED_HINT(st.evidence.same_folder_runs) : '') + (st?.evidence?.changes?.truncated ? TRUNCATED_HINT : '') + (st?.evidence?.worktrees?.length ? WORKTREE_HINT(st.evidence.worktrees) : '') + (st?.approvals_allowed?.length ? APPROVALS_HINT(st.approvals_allowed) : '')
  const checked = st?.evidence?.checks_review === 'none' ? CHECKS_ONLY_HINT : ENDED_HINT
  const missing = checks?.some((c) => !c.passed && MISSING_TOOL.test(c.output_tail ?? ''))
  const hint = (checks?.length ? checked : NO_CHECKS_HINT) + (missing ? ENV_HINT : '') + shared + receiptHint(st?.receipt)
  return st?.goal ? `${goalHint(st.goal, st.session_id)} ${hint}` : hint
}

// A Harness goal starts the session's next round by itself as soon as a turn ends, so a run
// that completed there is one stage of the work, not its end.
const FOLLOW_HOW = (sid) => `To follow it to its end, send nothing: call dsh_wait with session_id ${sid} (until "goal", the default, reports once when the goal stops; until "turn", when the user asked for progress reports, at most every 10 minutes, at the end of a round, with every round since the last report).`
export function goalHint(goal, sid) {
  if (goal.phase === 'active' && goal.activation !== 'disarmed') {
    return `This session has an active Harness goal (${goal.rounds_started} goal round(s) started${goal.max_rounds ? `, at most ${goal.max_rounds}` : ''}): Harness goes on with the next round by itself after this reply, so the work is not finished. Report this stage to the user as one stage. ${FOLLOW_HOW(sid)}`
  }
  if (goal.phase === 'active') return 'This session has an active Harness goal, but Harness will not go on with it by itself (for example after a Harness restart): tell the user to press Continue in Harness if they want it to go on.'
  return `The session's Harness goal is ${goal.phase}${goal.blocked_reason ? ` (${goal.blocked_reason.code}: ${goal.blocked_reason.message})` : ''}: it does not go on until the user deals with it in Harness.`
}

// A run in a session whose Harness goal goes on: its wait goes on with the goal.
// Also one that stopped after the run began: the rounds after the run's are its work too.
export const goalGoesOn = (st) => st?.state === 'completed' && !!st.session_id && !!st.goal && ((st.goal.phase === 'active' && st.goal.activation !== 'disarmed') || !!st.goal.ended_since_run)
// The run's wait followed on through its goal (f, from followResult): the follow's result, and,
// once the goal stopped, the run's checks run again then (budget_ms; without the time, the ones
// from the end of the run's own round).
export function throughGoal(run, f, { budget_ms = 180_000 } = {}) {
  const final = f.state === 'goal_ended' && run.evidence?.checks?.length
  const again = final && budget_ms >= 5000 ? evidence.recheck(config.batonHome, run.run_id, budget_ms) : null
  // The numbers are those of the run's own round; the checks, the last ones run.
  const receipt = run.receipt && f.state === 'goal_ended' ? {
    ...run.receipt,
    ...(again ? { checks: `${again.filter((c) => c.passed).length}/${again.length}` } : {}),
    ...(f.rounds?.length > 1 ? { first_round_only: true } : {}),
  } : null
  return {
    ...f, run_id: run.run_id,
    ...(final ? (again ? { checks: again, all_checks_passed: again.every((c) => c.passed) } : { checks: run.evidence.checks, checks_from: 'the end of the run\'s own round (no time left to run them again)' }) : {}),
    // A card the run's own round offered goes with it (it would be lost behind the goal's rounds).
    ...(run.card ? { card: run.card } : {}),
    // Going on through the run keeps the run's checks for the goal's end.
    ...(f.hint ? { hint: f.hint.replaceAll(AGAIN, AGAIN.replace('session_id', 'run_id')) + (run.card?.state === 'offered' && run.card.choices?.length ? CARD_HINT(run.card, run.run_id) : '') + receiptHint(receipt) } : {}),
  }
}

// What a follow wait (dsh_wait with session_id) returns, with what to do next.
const AGAIN = 'call dsh_wait again with the same session_id, until and this cursor'
const QUIET = 'While waiting, write no progress sentences.'
export function followResult(st) {
  const report = `Report to the user briefly, in their language: what the rounds did (the latest round's final_text, each earlier round's summary and tools), the files changed (changed_files) and how far the goal is (goal.rounds_started of goal.max_rounds).${st.rounds?.length > 1 ? ` For one round in full, read it with dsh_read_session (session_id ${st.session_id}) only if the user asks.` : ''}`
  switch (st.state) {
    case 'report': return { ...st, hint: `${report} Then ${AGAIN}. ${QUIET}` }
    case 'following': return { ...st, hint: `No report is due yet: ${AGAIN}, with no progress note in between. ${QUIET}` }
    case 'goal_ended': return { ...st, hint: `The goal stopped (${st.ended_because}${st.goal?.blocked_reason ? `: ${st.goal.blocked_reason.message}` : ''}), so following is over. ${report}${st.ended_because === 'blocked' || st.ended_because === 'paused' ? ' It needs the user before it goes on: say so.' : ''}` }
    case 'needs_input': return st.question
      ? asking(st, askHint(countOf(st.question), `dsh_answer and session_id ${st.session_id} (no run_id)`, AGAIN))
      : { ...st, hint: `Harness waits for something only a person can do in its window: an approval, or a question left open when the plugin reloaded (it is answered in the Harness window, not with dsh_answer). Tell the user, then ${AGAIN}.` }
    case 'needs_resume': return { ...st, hint: 'The goal is still active, but Harness will not go on with it by itself (for example after a Harness restart). Tell the user to press Continue in Harness, and stop following until they have.' }
    case 'goal_stalled': return { ...st, hint: 'The goal is active, yet no new round has started for 5 minutes: Harness may have stopped going on with it (for example after a restart). Tell the user; they can press Continue in Harness. Stop following until they have.' }
    case 'no_goal': return { ...st, hint: 'This session has no Harness goal, so there is nothing to follow. To get a reply from it, send a message with dsh_send and wait for that run.' }
    default: return st
  }
}

// A run that stopped because the DeepSeek balance ran out: sending again fails the same way.
export const QUOTA_HINT = 'The run stopped because the DeepSeek account has no balance left. Do not send again or retry: every send fails the same way until the balance is topped up. Tell the user, in their language, to top up (Harness → Settings → Account, or platform.deepseek.com), then send to the same session to continue where it stopped.'
const outOfBalance = (st) => st.state === 'failed' && (['ACCOUNT_QUOTA', 'QUOTA'].includes(st.turn_end?.error?.code) || st.turn_end?.error?.status === 402 || /insufficient balance/i.test(st.error ?? ''))

// What to do when a run stops to ask a person (dsh_wait, wait_command and the instructions say it).
// The question goes back to the client, which asks the user its own way and submits their
// answer. dsh-baton no longer steers how the client asks or lets it answer for the user: hints,
// a plugin-page setting, laid-out calls and forms were each followed by some clients and
// permission modes and refused or ignored by others (Codex app, Claude Code auto mode;
// 2026-11-08 to 11-19).
export const OWN_WORDS = 'On a single choice, text replaces the option.'
export const ASKED = 'Ask the user (your own question tool, or a message), your recommendation first if you have one, and submit their answer.'
export const askHint = (n, answerWith, then) => `Harness asks the user ${n} question(s). Ask the user (your own question tool, or a message), your recommendation first if you have one, and submit their answer with ${answerWith}: an option, or their own words (text; ${OWN_WORDS.toLowerCase().replace(/\.$/, '')}). Then ${then}.`
const countOf = (q) => q?.count ?? q?.questions?.length ?? 1
const NEEDS_INPUT_HINT = (st) => st.question
  ? askHint(countOf(st.question), 'dsh_answer', 'wait for the run again')
  : 'The run waits for something only a person can do in the Harness UI: an approval, or a question left open when the plugin reloaded (it is answered in the Harness window, not with dsh_answer). Tell the user, then wait for the run again.'
// The hint first, then the rest of the status.
export function asking(st, hint) {
  const { hint: _old, ...rest } = st
  return { hint, ...rest }
}

// A run the user stopped in the Harness UI: its turn ended aborted, by the user. With the usual
// hint, Codex took that for a failure and sent the task again each time the user stopped it
// (Windows, 2026-11-08). The UI stop leaves background jobs of the session running; dsh_cancel
// stops them too.
export const stoppedByUser = (st) => st?.state === 'failed' && st.turn_end?.kind === 'aborted' && st.turn_end?.reason?.kind === 'user'
export const USER_STOPPED_HINT = 'The user stopped this run in Harness (stopped_by_user). It is not a failure to repair: do not send it again, continue it or send fixes. Tell the user it was stopped and what evidence shows it got done, then ask what to do next. Background jobs it started may still be running in that session; stop them with dsh_cancel and its session_id only if the user asks.'
// Ended by something other than the work: Harness restarting under the run, or a cancel (dsh_cancel,
// or in Harness: the user stopping the session drops its queued messages, or removing one). Sending
// again on one's own would override the user here too.
export const INTERRUPTED_HINT = 'Harness restarted or quit while this run was going, and its turn was stopped (interrupted). It is not a failure in the work: do not send it again or continue it on your own. Tell the user Harness was restarted and what evidence shows the run got done, then ask whether to run it again or continue in the same session.'
export const CANCELLED_HINT = 'This run was cancelled before it finished: with dsh_cancel, or in Harness, where the user stopped the session or removed the queued message. If you did not cancel it yourself, the user did: do not send it again. Tell the user it was cancelled and ask what to do next.'
// The hint for a run that did not end by its own work, or null for one that did.
export function stopHint(st) {
  if (stoppedByUser(st)) return { stopped_by_user: true, hint: USER_STOPPED_HINT }
  if (st?.state === 'interrupted') return { hint: INTERRUPTED_HINT }
  if (st?.state === 'cancelled') return { hint: CANCELLED_HINT }
  return null
}

// The result of a run that ended, kept short: the client already knows what it sent, and a
// completed run's event log is only the work behind final_text (dsh_status still has it).
// A run that did not complete keeps its last events, to show where it stopped.
function ended({ recent_events, message_preview, backend, ...st }) {
  const out = { ...st, ...(st.state !== 'completed' && recent_events?.length ? { recent_events: recent_events.slice(-5) } : {}) }
  if (outOfBalance(st)) return { ...out, hint: QUOTA_HINT }
  const stop = stopHint(st)
  if (stop) return { ...out, ...stop }
  out.hint = endedHint(st)
  // The hint has the numbers as a line, so they are not printed twice; throughGoal still reads them.
  if (out.receipt) Object.defineProperty(out, 'receipt', { enumerable: false })
  return out
}


// What dsh_wait returns for a run that ended or stopped to ask (the Codex Stop hook returns the same).
export const waitResult = (st) => (st.needs_input ? asking(st, NEEDS_INPUT_HINT(st)) : ended(st))

// The asking model marks its favourite option in the label ("(Recommended)", "（推荐）").
// Clients relaying the question tended to repeat that mark as their own advice, so the
// label is cleaned and the mark moves to harness_suggested: what the asker suggests, kept
// apart from the recommendation the client has to form itself. Harness still matches a
// cleaned label when it is chosen by label.
const MARK = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*/gi
// The mark inside other brackets too: "Markdown（.md，推荐）" (Windows, 2026-11-18).
const INNER_MARK = /\s*[,，、;；]\s*(?:recommended|推荐)\s*(?=[)）])|(?<=[(（])\s*(?:recommended|推荐)\s*[,，、;；]\s*/gi
const cleanLabel = (label) => String(label).replace(MARK, ' ').replace(INNER_MARK, '').trim()
export function shapeQuestion(question) {
  if (!Array.isArray(question?.questions)) return question
  return {
    ...question,
    questions: question.questions.map((q) => {
      let suggested = null
      const options = (q.options ?? []).map(({ recommended, ...o }) => {
        const label = cleanLabel(o.label)
        if (!suggested && (recommended || label !== o.label)) suggested = { number: o.number, label }
        return { ...o, label }
      })
      return { ...q, options, ...(suggested ? { harness_suggested: suggested } : {}) }
    }),
  }
}
const ENDED = new Set(['completed', 'failed', 'cancelled', 'interrupted'])
const shaped = (st) => {
  if (!st || typeof st !== 'object') return st
  const out = st.question ? { ...st, question: shapeQuestion(st.question) } : st
  return Array.isArray(st.answers) ? { ...out, answers: st.answers.map((a) => (Array.isArray(a?.selected) ? { ...a, selected: a.selected.map(cleanLabel) } : a)) } : out
}

// The folder a run works in: given with dsh_send, or that of its workspace or session.
// A session that opened in a folder containing its work folder (host: sessionHome) runs its
// checks in the work folder, on later sends too: kept per session, newest 200.
const workFoldersFile = () => path.join(config.batonHome, 'work-folders.json')
function rememberWorkFolder(sessionId, folder) {
  try {
    const all = readJson(workFoldersFile()) ?? {}
    delete all[sessionId]
    all[sessionId] = folder
    const keys = Object.keys(all)
    for (const k of keys.slice(0, Math.max(0, keys.length - 200))) delete all[k]
    fs.mkdirSync(config.batonHome, { recursive: true })
    writeJson(workFoldersFile(), all)
  } catch { /* checks then run in the session's own folder */ }
}
async function runFolder(a, st, host) {
  if (st?.work_folder && fs.existsSync(st.work_folder)) return st.work_folder
  if (a.cwd) return path.resolve(a.cwd.replace(/^~(?=$|[\\/])/, os.homedir()))
  // A kept folder that is gone (deleted, a drive not connected): the session's own folder instead.
  const kept = a.session_id ? readJson(workFoldersFile())?.[a.session_id] : undefined
  if (typeof kept === 'string' && fs.existsSync(kept)) return kept
  if (st?.cwd) return st.cwd
  try {
    if (host && a.workspace_id) return (await hostCall('workspaces')).find((w) => w.id === a.workspace_id)?.path
    const sid = a.session_id ?? st?.session_id
    if (!sid) return
    const query = { query: sid, limit: 5 }
    const sessions = host ? await hostCall('list_sessions', query) : listSessions(query)
    return sessions.find((x) => x.session_id === sid)?.cwd
  } catch { /* no folder, no evidence */ }
  return undefined
}
const withEvidence = (st) => {
  if (!st || !ENDED.has(st.state) || !st.run_id) return st
  const ev = evidence.collect(config.batonHome, st.run_id)
  // The session moved into a worktree: later sends to it check that worktree too.
  const moved = ev?.worktrees?.at(-1)?.path
  if (moved && st.session_id) rememberWorkFolder(st.session_id, moved)
  return ev ? { ...st, evidence: ev, ...(st.receipt ? { receipt: { ...st.receipt, ...evidenceCounts(ev) } } : {}) } : st
}

// An older plugin answers a method it does not have with "Unknown method": say to update it.
const tooOld = (method, what) => (error) => {
  if (!new RegExp(`Unknown method: ${method}|Unknown run: undefined`).test(error?.message)) throw error
  throw new Error(`The Harness plugin dsh-baton-host ${hostVersion ?? ''} is too old to ${what}; this MCP server is ${VERSION}. Update the plugin in Harness: Plugins → dsh-baton-host → Uninstall, then Add plugin → dsh-baton-host@${VERSION}.`.replace('  ', ' '))
}

const tag = (backend, value) => (Array.isArray(value) ? value.map((v) => ({ ...v, backend })) : { ...value, backend })

// Follow a goal for up to total_s, one host call per chunk_s, from the same cursor each time.
// A host that went away (Harness restarting or updating) is waited for, HOST_BACK_MS at most:
// the follow then goes on and finds the goal as Harness left it (after a restart, disarmed).
const HOST_BACK_MS = 180_000
const hostGone = (e) => !!e?.hostDown || /closed the connection|needs the dsh-baton-host plugin running|did not answer/.test(e?.message ?? '')
export async function followThrough(params, { total_s, chunk_s = 300, onChunk, signal } = {}) {
  const started = Date.now()
  const deadline = started + total_s * 1000
  let cursor = params.cursor, since_ms = params.since_ms, lostSince = null
  for (;;) {
    if (signal?.aborted) return { session_id: params.session_id, cancelled: true }
    const left = Math.ceil((deadline - Date.now()) / 1000)
    let st
    try {
      st = await api.follow({ ...params, cursor, since_ms: cursor ? undefined : since_ms, timeout_s: Math.max(1, Math.min(chunk_s, left)) })
      lostSince = null
    } catch (e) {
      if (!hostGone(e)) throw e
      lostSince ??= Date.now()
      // No cursor yet: go on from when this follow began, not from after the restart.
      since_ms ??= started
      if (Date.now() - lostSince > HOST_BACK_MS || Date.now() >= deadline) throw e
      await new Promise((r) => setTimeout(r, 5000))
      continue
    }
    if (!st.timed_out || Date.now() >= deadline) return st
    cursor = st.cursor
    onChunk?.(st)
  }
}

// How often a wait looks for Harness again while it is not running.
const HOST_RETRY_MS = Number(process.env.DSH_BATON_HOST_RETRY_MS) || 2000
// again: how to wait once Harness is back (dsh_wait for one run or several, or the CLI command).
export const harnessDownHint = (again = 'call dsh_wait again with the same run_id') => `DeepSeek Harness is not running (closed, or restarting), so the run cannot be followed right now; Harness ends a running turn when it quits. Do not send the task again. Tell the user Harness is closed and to open it; then ${again}: it reports how the run ended (interrupted, if Harness quit while it ran).`
export const HARNESS_DOWN_HINT = harnessDownHint()

export const api = {
  async workspaces({ signal } = {}) {
    if (!(await useHost({ signal }))) throw new Error('Listing workspaces needs the dsh-baton-host plugin running inside DeepSeek Harness.')
    return hostCall('workspaces', {}, { signal })
  },
  async models({ signal } = {}) {
    if (!(await useHost({ signal }))) throw new Error('Listing models needs the dsh-baton-host plugin running inside DeepSeek Harness.')
    try {
      return await hostCall('models', {}, { signal })
    } catch (error) {
      if (!/Unknown method: models/.test(error?.message)) throw error
      throw new Error(`The Harness plugin dsh-baton-host ${hostVersion ?? ''} is too old to list models; this MCP server is ${VERSION}. Update the plugin: Plugins → dsh-baton-host → Uninstall, then Add plugin → dsh-baton-host@${VERSION}.`.replace('  ', ' '))
    }
  },
  async create_workspace(a, { signal } = {}) {
    if (!(await useHost({ signal }))) throw new Error('Creating workspaces needs the dsh-baton-host plugin running inside DeepSeek Harness.')
    return hostCall('create_workspace', a, { signal })
  },
  async list_sessions(a = {}) {
    return (await useHost({ launch: false, offline: true })) ? tag('host', await hostCall('list_sessions', a)) : tag('headless', listSessions(a))
  },
  async read_session(a) {
    return (await useHost({ launch: false, offline: true })) ? tag('host', await hostCall('read_session', a)) : tag('headless', readSession(a))
  },
  // checks stay here: dsh-baton runs them itself when the run ends (see evidence.mjs).
  async send({ checks, ...a }, { launch = true, signal, idleSession } = {}) {
    const host = await useHost({ launch, signal })
    const reused = host && idleSession ? await idleSession() : null
    if (reused) {
      const { cwd, workspace_id, conversation_folder, ...rest } = a
      a = { ...rest, session_id: reused }
    }
    const review = reviewMode()
    if (Array.isArray(checks) && checks.length && typeof a.message === 'string') a.message += reviewRequest(a.message, review)
    if (a.model != null || a.reasoning_effort != null) {
      if (!host) throw new Error('Choosing a model needs the dsh-baton-host plugin running inside DeepSeek Harness. Nothing was sent; send again without model and reasoning_effort to use the Harness default.')
      // An older plugin would drop model silently and run on the default: ask it first.
      await hostCall('models', {}, { signal }).catch((error) => {
        if (!/Unknown method: models/.test(error?.message)) throw error
        throw new Error(`The Harness plugin dsh-baton-host ${hostVersion ?? ''} is too old to choose a model; this MCP server is ${VERSION}. Nothing was sent. Update the plugin: Plugins → dsh-baton-host → Uninstall, then Add plugin → dsh-baton-host@${VERSION}, or send without model.`.replace('  ', ' '))
      })
    }
    // A client whose tool list predates team (a conversation open since before an update) sends
    // it as the string "true" or "false": take that as the boolean it means.
    if (typeof a.team === 'string' && /^(true|false)$/i.test(a.team.trim())) a = { ...a, team: a.team.trim().toLowerCase() === 'true' }
    // Agent Teams live in Harness itself; a plugin without the team feature would drop it silently.
    if (a.team != null) {
      if (!host) throw new Error('Agent Teams need the dsh-baton-host plugin running inside DeepSeek Harness. Nothing was sent.')
      if (!hostFeatures.includes('team')) throw new Error(`The Harness plugin dsh-baton-host ${hostVersion} is too old to turn on Agent Teams; this MCP server is ${VERSION}. Nothing was sent. Update the plugin (Plugins → dsh-baton-host → Update to ${VERSION}), or send without team.`)
    }
    // No Harness CLI to run the turn without the app (the Windows app has none on PATH): what
    // is wrong is that Harness is not running, not that a CLI is missing.
    if (!host) { try { dshBin() } catch { throw new Error('DeepSeek Harness is not running, or its dsh-baton-host plugin is switched off: open Harness (Plugins → dsh-baton-host on) and send again.') } }
    signal?.throwIfAborted()
    if (!host) { const { origin: _, ...rest } = a; a = rest }
    const st = host ? tag('host', await hostCall('send', a, { signal })) : tag('headless', await waitForSessionId(startRun(a)))
    if (st.work_folder && st.session_id) rememberWorkFolder(st.session_id, st.work_folder)
    evidence.prepare(config.batonHome, { run_id: st.run_id, session_id: st.session_id, cwd: await runFolder(a, st, host), checks, checks_review: review })
    return reused ? { ...st, continued_session: reused } : st
  },
  async status({ run_id, session_id, tail = 20 }) {
    if (!run_id && session_id) {
      if (!(await useHost({ launch: false }))) throw new Error('A session\'s status needs the dsh-baton-host plugin running inside DeepSeek Harness.')
      return shaped(await hostCall('status', { session_id }).catch(tooOld('status', 'look at a session by its id')))
    }
    if (!run_id) throw new Error('run_id or session_id is required')
    return withEvidence(shaped(isHostRun(run_id) ? tag('host', await hostCall('status', { run_id, tail })) : tag('headless', runStatus(run_id, { tail }))))
  },
  // Wait on a session's Harness goal without sending anything (host follow()); a report that
  // has rounds in it also lists the files changed in the session's folder since the last one.
  async follow({ session_id, until = 'goal', cursor, since_ms, every_s = 600, timeout_s = 300 }) {
    if (!session_id) throw new Error('session_id is required')
    if (!(await useHost({ launch: false }))) throw new Error('Following a session needs the dsh-baton-host plugin running inside DeepSeek Harness.')
    const st = shaped(await hostCall('follow', { session_id, until, cursor, ...(since_ms ? { since_ms } : {}), every_s, timeout_s }, { timeoutMs: (timeout_s + 15) * 1000 }).catch(tooOld('follow', 'follow a goal')))
    // An older plugin's timed-out call still carries the rounds: they come with the report.
    if (st.timed_out && Array.isArray(st.rounds)) {
      const { rounds, earlier_rounds_not_shown: earlier = 0, ...rest } = st
      return { ...rest, rounds_since_report: rounds.length + earlier }
    }
    if (st.timed_out) return st
    if (st.state === 'no_goal' || !st.cwd) return st
    // A session that opened in a folder around its work folder: the work folder's files only.
    const kept = readJson(workFoldersFile())?.[session_id]
    const changed = evidence.changedSince(typeof kept === 'string' ? kept : st.cwd, Date.parse(st.since) || 0)
    return changed ? { ...st, changed_files: changed } : st
  },
  async wait({ run_id, timeout_s = 300 }) {
    if (!isHostRun(run_id)) return withEvidence(tag('headless', await waitRun(run_id, { timeout_s })))
    // Harness quit or restarting: wait for it to come back within the same call (the plugin then
    // reports the run as interrupted) instead of failing, which had Codex retry every few seconds.
    const deadline = Date.now() + timeout_s * 1000
    for (;;) {
      const left = Math.max(1, Math.ceil((deadline - Date.now()) / 1000))
      try {
        return withEvidence(shaped(tag('host', await hostCall('wait', { run_id, timeout_s: left }, { timeoutMs: (left + 15) * 1000 }))))
      } catch (error) {
        if (!(error?.hostDown || error?.hostClosed)) throw error
        if (Date.now() + HOST_RETRY_MS >= deadline) return { run_id, state: 'unknown', timed_out: true, harness_down: true, backend: 'host' }
        await new Promise((r) => setTimeout(r, HOST_RETRY_MS))
      }
    }
  },
  async cancel({ run_id, session_id }, { signal } = {}) {
    if (run_id && !isHostRun(run_id)) return tag('headless', cancelRun(run_id))
    await useHost({ signal })
    return tag('host', await hostCall('cancel', { run_id, session_id }, { timeoutMs: 40000, signal }))
  },
  async trace(a, { signal } = {}) {
    if (!(await useHost({ launch: false, signal }))) throw new Error('Trace needs a running dsh-baton-host.')
    return hostCall('trace', a, { signal }).catch(tooOld('trace', 'read traces'))
  },
  async archive_session(a, { signal } = {}) {
    if (!(await useHost({ launch: false, signal }))) throw new Error('Archiving needs the dsh-baton-host plugin running inside DeepSeek Harness.')
    const call = (args) => hostCall('archive_session', args, { signal, timeoutMs: 40000 }).catch(tooOld('archive_session', 'archive sessions'))
    const ids = a?.session_ids
    // Anything but a plain list of ids goes to the plugin as it is, which refuses it before archiving any.
    if (!Array.isArray(ids) || !ids.length || Object.keys(a).length > 1 || ids.some((id) => typeof id !== 'string' || !id || id.trim() !== id)) return call(a)
    // One call per session: each has its own time limit, and a cancelled batch stops at the next one.
    const results = []
    let failed = null
    for (const session_id of new Set(ids)) {
      signal?.throwIfAborted()
      if (failed) { results.push({ session_id, archived: false, error: `Not tried: ${failed}` }); continue }
      try { results.push(await call({ session_id })) } catch (error) {
        if (!results.length) throw error
        failed = error.message
        results.push({ session_id, archived: false, error: `${failed}. It may still be archived: check dsh_session_activity.` })
      }
    }
    return { results }
  },
  async rename_session(a, { signal } = {}) {
    if (!(await useHost({ signal }))) throw new Error('Renaming needs the dsh-baton-host plugin running inside DeepSeek Harness.')
    return hostCall('rename_session', a, { signal })
  },
  async rename_workspace(a, { signal } = {}) {
    if (!(await useHost({ signal }))) throw new Error('Renaming needs the dsh-baton-host plugin running inside DeepSeek Harness.')
    return hostCall('rename_workspace', a, { signal })
  },
  async activity({ session_id }) {
    if (!(await useHost({ launch: false }))) throw new Error('Session activity needs the dsh-baton-host plugin running inside DeepSeek Harness.')
    return hostCall('activity', { session_id })
  },
  async update_queued(a, { signal } = {}) {
    if (!(await useHost({ signal }))) throw new Error('Changing a queued message needs the dsh-baton-host plugin running inside DeepSeek Harness.')
    try {
      return await hostCall('update_queued', a, { signal })
    } catch (error) {
      if (!/Unknown method: update_queued/.test(error?.message)) throw error
      throw new Error(`The Harness plugin dsh-baton-host ${hostVersion ?? ''} is too old to change queued messages; this MCP server is ${VERSION}. Update the plugin in Harness: Plugins → dsh-baton-host → Uninstall, then Add plugin → dsh-baton-host@${VERSION}.`.replace('  ', ' '))
    }
  },
  // reason and recommend (dsh_answer arguments of 0.6.16 drafts and older clients' memories)
  // are dropped: nothing in them goes to Harness.
  async answer({ reason: _reason, recommend: _recommend, ...a }, { signal } = {}) {
    if (!(await useHost({ signal }))) throw new Error('Answering a question needs the dsh-baton-host plugin running inside DeepSeek Harness.')
    try {
      return shaped(await hostCall('answer', a, { signal }))
    } catch (error) {
      if (!/Unknown method: answer/.test(error?.message)) throw error
      throw new Error(`The Harness plugin dsh-baton-host ${hostVersion ?? ''} is too old to answer questions; this MCP server is ${VERSION}. Answer in the Harness window, or update the plugin: Plugins → dsh-baton-host → Uninstall, then Add plugin → dsh-baton-host@${VERSION}.`.replace('  ', ' '))
    }
  },
  // Act on the card a run's reply offered, as its button in Harness does.
  async card(a, { signal } = {}) {
    if (!(await useHost({ signal }))) throw new Error('Acting on a Harness card needs the dsh-baton-host plugin running inside DeepSeek Harness.')
    try {
      return await hostCall('card', a, { signal })
    } catch (error) {
      if (!/Unknown method: card/.test(error?.message)) throw error
      throw new Error(`The Harness plugin dsh-baton-host ${hostVersion ?? ''} is too old to act on cards; this MCP server is ${VERSION}. Click the card in the Harness window, or update the plugin.`.replace('  ', ' '))
    }
  },
  async list_runs({ limit = 10, session_id } = {}) {
    // Local run history must remain readable even with Harness closed.
    // An older plugin ignores session_id, so the host's runs are filtered here too.
    const host = (await hostAvailable()) ? tag('host', await hostCall('list_runs', { limit: session_id ? 100 : limit, session_id })).filter((r) => !session_id || r.session_id === session_id) : []
    return [...host, ...tag('headless', listRuns({ limit, session_id }))].sort((x, y) => String(y.started_at).localeCompare(String(x.started_at))).slice(0, limit).map(shaped)
  },
}
