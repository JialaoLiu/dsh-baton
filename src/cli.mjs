#!/usr/bin/env node
// Command-line entry. `wait` is meant for an orchestrator that runs it as a
// background shell command and is woken up when the command exits.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { receipt, receiptLine } from '../host/lib/trace.js'
import * as core from './core.mjs'
import { setup } from './setup.mjs'
import { cliCommand } from './register.mjs'
import { runHook, parseHookInput } from './codex-hook.mjs'
import { markWaiting } from './waiters.mjs'
import { batonHome } from '../host/lib/socket.js'
import { origin } from './origin.mjs'

// Wait for a run by reading its record file (<baton home>/host-runs/<run_id>.json, written by
// the plugin within a second of each change) when this process may not talk to Harness.
// It ends when the run ends or stops for a person; dsh_wait then gives the full result at once.
async function waitOnRunFile(runId, total_s) {
  const file = path.join(batonHome(), 'host-runs', `${runId}.json`)
  const end = Date.now() + total_s * 1000
  let rec = null
  while (Date.now() < end) {
    try { rec = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { /* not written yet, or mid-write */ }
    if (rec && !['queued', 'running'].includes(rec.state)) break
    await new Promise((r) => setTimeout(r, 2000))
  }
  if (!rec) return { run_id: runId, state: 'unknown', hint: `No record for ${runId} in ${path.dirname(file)}. Call dsh_wait with this run_id.` }
  const ended = !['queued', 'running'].includes(rec.state)
  return {
    run_id: runId, state: rec.state, session_id: rec.sessionId, timed_out: !ended,
    ...(ended && rec.state !== 'waiting' && receipt(rec) ? { receipt: receiptLine(receipt(rec)) } : {}),
    ...(rec.finalText ? { final_text: rec.finalText } : {}),
    ...(rec.error ? { error: rec.error } : {}),
    ...(rec.card ? { card: rec.card } : {}),
    hint: !ended ? 'Still running. Run this same wait command again in the background.'
      : rec.state === 'waiting' ? 'The run stopped to ask a person. Call dsh_wait with this run_id: it returns the question at once.'
      : 'The run has ended. Call dsh_wait with this run_id once: it returns at once with the full result (evidence, checks).',
  }
}

const CODEX_WAIT = 'Keep one foreground wait until Harness replies or needs input. Do not poll status, activity, session messages, logs or files, repeat the delegated work, or end your turn expecting a wake-up. Only do separate work if explicitly requested. In a script cell start with // @exec: {"yield_time_ms": 300000}. If exec_command returns a session_id, keep awaiting write_stdin with empty chars and yield_time_ms 300000 in that cell until exit. If the cell yields, resume that cell with the longest wait. A yield is not a timeout. Relay new user instructions promptly.'

const USAGE = `Usage: dsh-baton <command> [args]

  Codex: prefer ask --from codex for one blocking call. After send, run wait_command immediately.
  ${CODEX_WAIT}

  setup [--remove]                                        register the MCP server for Claude Code, Codex and Antigravity
  codex-stop-hook                                         the Codex Stop hook of plugins 0.6.0–0.6.3, for conversations opened before 0.6.4
  workspaces                                              list Harness sidebar workspaces (host plugin)
  new-workspace <dir> [--title <t>]                       register (and create) a folder as a workspace
  sessions [--cwd <dir>] [--query <text>] [--limit <n>]   list saved sessions
  read <session_id> [--last <n>]                          show recent messages
  send [--session <id> | --cwd <dir> | --workspace <id>] [--mode followup|steer] [--from <name>] <message...>
                                                          start a run (message may be "-" for stdin)
  ask [--session <id> | --cwd <dir> | --workspace <id>] [--from <name>] [--timeout <seconds>] <message...>
                                                          send and wait in one command: print Harness's reply
                                                          (--from dot with no folder: the ~/ChatGPT_Dot workspace)
  status <run_id> | <session_id>                          show a run's progress, or a session's (with its goal)
  wait <run_id> [--timeout <seconds>] [--until goal|turn] [--every 10m] [--cursor <c>]
                                                          block until the run ends (or asks a person), print it; in a
                                                          session with a Harness goal, until the goal stops
  follow <session_id> [--until goal|turn] [--every 10m] [--cursor <c>] [--timeout <seconds>]
                                                          follow a session's Harness goal without sending; print the next report
  trace <run_id> [view] [--id E12] [--part args|result|error] [--cursor c] [--limit n] [--bytes n]
  trace --session <session_id> [view] [--turn n]           summary, steps, errors, sources, files, item
  archive <session_id> [session_id ...]                   archive idle sessions by id
  rename <session_id> <title>                             rename a session
  rename-workspace <workspace_id|dir> <title>             rename a workspace (sidebar title)
  activity <session_id>                                   what the session is doing now (turn, sub-agents, jobs)
  cancel <run_id> | --session <id>                        stop the session's turn, sub-agents and jobs
  queued <run_id> edit <message...> | remove | steer      change a message still waiting in Harness's queue
  answer <run_id> | --session <id> '<answers JSON>'       answer the questions a run (or a session's goal) is waiting on
  runs [--session <id>] [--limit <n>]                     list recent runs`

function parse(argv) {
  const flags = {}, rest = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[++i]
    else rest.push(argv[i])
  }
  return { flags, rest }
}

const [cmd, ...argv] = process.argv.slice(2)
const { flags, rest } = parse(argv)
const self = (args) => cliCommand(args, { cli: process.argv[1], shell: flags.shell })

const print = (v) => console.log(JSON.stringify(v, null, 2))
// --every 10m | 600s | 10 (minutes), default 10 minutes.
function everySeconds(v) {
  const every = String(v ?? '10m').match(/^(\d+)\s*(m|min|s)?$/i)
  return every ? Number(every[1]) * (/^s$/i.test(every[2] ?? '') ? 1 : 60) : 600
}

async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  const buf = Buffer.concat(chunks)
  // UTF-16 with its BOM (FF FE), as some Windows pipes write it; otherwise UTF-8.
  return buf[0] === 0xff && buf[1] === 0xfe ? buf.subarray(2).toString('utf16le') : buf.toString()
}

// The send arguments of send and ask. --from names the sender shown on the message in Harness
// ("Sent by Dot from another chat"), as an MCP client's name does; else DSH_BATON_SENDER.
function sendArgs(message, flags) {
  const sender = core.senderOf(flags.from ?? core.setting('SENDER'))
  const from = origin(sender)
  return { message, sender, ...(from ? { origin: from } : {}), session_id: flags.session, cwd: flags.cwd, workspace_id: flags.workspace, ...(flags.mode ? { mode: flags.mode } : {}) }
}

// Detect the terminal without changing the sender label of an unlabelled message.
const codexTerminal = () => (core.senderOf(flags.from ?? core.setting('SENDER')) ?? (process.env.CODEX_THREAD_ID && 'codex')) === 'codex'
const codexWait = (id) => self(`wait ${id} --from codex`)

// The fixed workspace of a sender that runs ask without a folder.
const HOMES = { dot: { dir: 'ChatGPT_Dot', title: 'ChatGPT Dot' } }

// ask's output: the client that runs it has this command line, not the dsh_* tools, so its
// hint says what to run next here (with the same --from, so the next message is labelled too).
function cliHints(v, sender) {
  const { hint: mcpHint, ...out } = v
  const sid = out.session_id
  const onGoal = !!out.until // a follow through the session's Harness goal (wait went on after the run)
  const next = out.follow_command ?? self(`wait ${out.run_id}`)
  const goOn = self(`ask --session ${sid}${sender ? ` --from ${sender}` : ''} "<next message>"`)
  const goal = out.goal ? ` (goal: ${out.goal.rounds_started ?? '?'} of ${out.goal.max_rounds ?? '?'} rounds)` : ''
  let hint
  if (out.state === 'unreachable' || out.harness_down) hint = `Harness did not answer (is it open?). When it is, run: ${next}`
  // An approval (or a question left from before a plugin reload) is answered in the Harness
  // window only: the answer command would be refused.
  else if (out.needs_input && !out.question) hint = `Harness waits for the user in its own window (an approval). Tell the user to answer it there, then run: ${next}`
  // A question of a goal round belongs to the session (the run it came through has ended).
  else if (out.question) hint = `Harness is asking the user something (question). Ask the user, then answer with ${self(`answer ${onGoal ? `--session ${sid}` : out.run_id} '<answers JSON>'`)} and run: ${next}`
  else if (out.timed_out || ['queued', 'running', 'following'].includes(out.state)) hint = `Harness is still working${goal}. To keep waiting, run: ${next}`
  else if (out.state === 'report') hint = `Harness goes on with its goal by itself${goal}: rounds holds what it did since the last report (the latest in full). Tell the user, then run follow_command to wait for the next report.`
  else if (out.state === 'goal_ended') hint = `The Harness goal stopped (${out.ended_because}${out.goal?.blocked_reason ? `: ${out.goal.blocked_reason.message}` : ''}): rounds holds its replies, the latest in full. Tell the user what it did${['blocked', 'paused'].includes(out.ended_because) ? ', and that it needs them in Harness before it goes on' : ''}. To go on in this Harness conversation, run: ${goOn}`
  else if (out.state === 'needs_resume' || out.state === 'goal_stalled') hint = `The Harness goal is active but Harness is not going on with it by itself (for example after a restart). Tell the user they can press Continue in Harness.`
  else if (out.state === 'completed') hint = `Harness replied: final_text is its answer. Tell the user what it says.${out.card?.state === 'offered' ? ' Harness also offered a card below its reply; the user can answer it in the Harness window.' : ''} To go on in this same Harness conversation, run: ${goOn}`
  else hint = `The run ended without a reply (state ${out.state}${out.error ? `: ${out.error}` : ''}). Tell the user; do not send it again unless they ask.`
  // The commands start with a quoted path: PowerShell runs that only after & (Dot, Windows 2026-12-05).
  if (process.platform === 'win32' && flags.shell !== 'powershell' && hint.includes('"')) hint += ' In PowerShell, put "& " before the command.'
  return { ...out, hint: hint + core.receiptPart(mcpHint) }
}

// Wait for a run and print it (wait, and ask after its send). With ask, the hints name this
// command line instead of the MCP tools, which the asking client does not have.
async function waitRun(runId, flags, { ask = false } = {}) {
  const print = (v) => {
    const out = ask ? cliHints(v, typeof ask === 'string' ? ask : undefined) : v
    if (codexTerminal() && v.timed_out && !v.needs_input && !v.harness_down && ['queued', 'running', 'following'].includes(v.state)) {
      out.wait_command = v.follow_command ?? codexWait(runId)
      out.hint = `The wait expired, not the task. Resume with ${out.wait_command}. ${CODEX_WAIT}`
    }
    console.log(JSON.stringify(out, null, 2))
  }
  // So that dsh_wait in the same client knows this run is waited for already.
  markWaiting(runId)
  const total_s = Number(flags.timeout) || 24 * 3600
  const waitStarted = Date.now()
  let st
  try {
    st = await core.api.wait({ run_id: runId, timeout_s: total_s })
  } catch (e) {
    // A sandboxed terminal (Antigravity on Windows) may not open Harness's pipe: wait on the
    // run's record file instead, which the plugin keeps up to date.
    if (!['EPERM', 'EACCES'].includes(e?.code)) throw e
    const r = await waitOnRunFile(runId, total_s)
    print(r)
    // 0 when a person is needed too, as on the pipe path (a non-zero exit shows as a failure).
    process.exitCode = ['completed', 'waiting'].includes(r.state) ? 0 : 1
    return
  }
  const stop = core.stopHint(st)
  // A Harness goal goes on after the run's own round: so does this wait, until the goal
  // stops (or the next report, with --until turn), with every round since the run began.
  if (core.goalGoesOn(st)) {
    const every_s = everySeconds(flags.every)
    // --timeout bounds the whole command, the run and the goal after it.
    const left = Math.max(1, total_s - Math.round((Date.now() - waitStarted) / 1000))
    const f = core.throughGoal(st, core.followResult(await core.followThrough({ session_id: st.session_id, until: flags.until ?? 'goal', ...(flags.cursor ? { cursor: flags.cursor } : { since_ms: Date.parse(st.started_at) || Date.now() }), every_s }, { total_s: left })))
    const again = f.cursor && ['report', 'following', 'needs_input'].includes(f.state)
      ? self(`wait ${runId} --until ${f.until} --cursor ${f.cursor}${f.until === 'turn' ? ` --every ${every_s}s` : ''}`)
      : undefined
    print({ ...f, ...(again ? { follow_command: again, hint: `${f.hint} To go on following, run follow_command in the background (not dsh_wait).` } : {}) })
    // 0 even when a person is needed: the output says so, and Claude Code showed exit 3 as a
    // red "failed" background command (Windows, 2026-11-18).
    process.exitCode = 0
    return
  }
  if (st.needs_input && st.question) {
    const { run_id, state, session_id, needs_input, question } = st
    print(core.asking({ run_id, state, session_id, needs_input, question }, core.askHint(question.count ?? question.questions?.length ?? 1, 'dsh_answer (or dsh-baton answer)', 'wait again')))
    return
  }
  print({
    run_id: st.run_id, state: st.state, session_id: st.session_id, timed_out: !!st.timed_out, error: st.error, final_text: st.final_text,
    // A goal goes on after this run: the hint says so and how to follow it.
    ...(st.goal ? { goal: st.goal, ...(st.goal.phase === 'active' ? { follow_command: self(`follow ${st.session_id}`) } : {}) } : {}),
    // The hint points at evidence: it goes with it (files changed, checks run, other runs in the folder).
    ...(st.evidence ? { evidence: st.evidence } : {}),
    // Approvals this plugin allowed during the run (the plugin page's default): the client says what was let through.
    ...(st.approvals_allowed?.length ? { approvals_allowed: st.approvals_allowed } : {}),
    // Background work still running when the run completed past the host's limit: the hint names it.
    ...(st.left_running?.length ? { left_running: st.left_running } : {}),
    // A card Harness offered below the reply (Personalized recommendations): the hint says what to do.
    ...(st.card ? { card: st.card } : {}),
    ...(st.state === 'completed' ? { hint: core.endedHint(st) } : {}),
    // Stopped by the user, cancelled, or cut off by a Harness restart: say so, or the client
    // takes it for a failure in the work and sends it again.
    ...(st.harness_down ? { harness_down: true, hint: core.harnessDownHint('run this same wait command again') } : {}),
    ...(stop ? { ...(st.turn_end ? { turn_end: st.turn_end } : {}), ...stop } : {}),
    ...(st.needs_input ? { needs_input: st.needs_input, hint: 'The run waits for a person in the Harness UI. Tell the user, then wait again.' } : {}) })
  process.exitCode = st.state === 'completed' ? 0 : st.needs_input ? 3 : 1
  return
}

async function main() {
  switch (cmd) {
    case 'setup':
      return console.log(await setup({ remove: argv.includes('--remove') }))
    case 'codex-stop-hook': {
      // Never fail the user's turn: on any error the hook prints nothing and the turn ends.
      const input = parseHookInput(await readStdin().catch(() => ''))
      if (!input) return
      const out = await runHook(input, { shape: core.waitResult }).catch(() => null)
      if (out) console.log(JSON.stringify(out))
      return
    }
    case '_run':
      return core.executeRun(rest[0])
    case 'workspaces':
      return print(await core.api.workspaces())
    case 'new-workspace':
      return print(await core.api.create_workspace({ path: rest[0], title: flags.title }))
    case 'sessions':
      return print(await core.api.list_sessions({ cwd: flags.cwd, query: flags.query, limit: Number(flags.limit) || 20 }))
    case 'read':
      return print(await core.api.read_session({ session_id: rest[0], last: Number(flags.last) || 10 }))
    case 'send': {
      const message = rest.join(' ') === '-' ? await readStdin() : rest.join(' ')
      const sent = await core.api.send(sendArgs(message, flags))
      if (!codexTerminal() || !/^[\w.-]+$/.test(sent.run_id ?? '') || !['queued', 'running'].includes(sent.state)) return print(sent)
      return print({ ...sent, wait_command: codexWait(sent.run_id), hint: `Run wait_command now. ${CODEX_WAIT}` })
    }
    case 'ask': {
      // send + wait in one command, for a client that runs shell commands but has no MCP
      // (ChatGPT's Dot): it prints Harness's reply and the command to go on in the same session.
      const message = rest.join(' ') === '-' ? await readStdin() : rest.join(' ')
      if (!message.trim()) throw new Error('Usage: dsh-baton ask [--session <id> | --cwd <dir>] [--from <name>] <message...>')
      const args = sendArgs(message, flags)
      // A new conversation with no folder given goes to the sender's own fixed workspace
      // (Dot: ~/ChatGPT_Dot), registered in Harness's sidebar the first time.
      const create = !args.session_id && !args.cwd && !args.workspace_id
      if (create) {
        const home = HOMES[args.sender]
        if (!home) throw new Error('A new conversation needs --cwd <dir> (or --session <id> to go on in one).')
        args.cwd = (await core.api.create_workspace({ path: path.join(os.homedir(), home.dir), title: home.title })).path
      }
      // Workspace registration already had this command's one chance to launch Harness.
      const sent = await core.api.send(args, { launch: !create })
      return waitRun(sent.run_id, flags, { ask: args.sender ?? true })
    }
    case 'status':
      return print(await core.api.status(rest[0]?.startsWith('session') || flags.session ? { session_id: flags.session ?? rest[0] } : { run_id: rest[0] }))
    case 'wait':
      return waitRun(rest[0], flags)
    case 'follow': {
      // Until the next report: waits in one call (no hour limit here), so a background
      // command wakes its client exactly then. --timeout makes it come back sooner.
      const every_s = everySeconds(flags.every)
      let st
      try {
        st = core.followResult(await core.followThrough({ session_id: rest[0], until: flags.until ?? 'goal', cursor: flags.cursor, every_s }, { total_s: Number(flags.timeout) || 24 * 3600 }))
      } catch (e) {
        // A sandboxed terminal (Antigravity on Windows) may not open Harness's pipe, and the run
        // records do not carry a goal's rounds: dsh_wait, run by the MCP server outside it, can.
        if (!['EPERM', 'EACCES'].includes(e?.code)) throw e
        print({ session_id: rest[0], state: 'unreachable', hint: `This terminal may not open Harness's pipe (${e.code}), and the Harness plugin takes no file requests (it is older than 0.6.23), so it cannot follow the goal. Call dsh_wait with session_id ${rest[0]}${flags.cursor ? ` and cursor ${flags.cursor}` : ''} instead, and again while it returns timed_out; updating the plugin on the Harness Plugins page lets this command follow in the background.` })
        process.exitCode = 1
        return
      }
      const again = st.cursor && ['report', 'following', 'needs_input'].includes(st.state)
        ? self(`follow ${rest[0]} --until ${st.until} --cursor ${st.cursor}${st.until === 'turn' ? ` --every ${every_s}s` : ''}`)
        : undefined
      print({ ...st, ...(again ? { follow_command: again, hint: `${st.hint} To go on following, run follow_command in the background (not dsh_wait).` } : {}) })
      process.exitCode = st.state === 'needs_input' ? 3 : 0
      return
    }
    case 'cancel':
      return print(await core.api.cancel(rest[0]?.startsWith('session') || flags.session ? { session_id: flags.session ?? rest[0] } : { run_id: rest[0] }))
    case 'queued':
      return print(await core.api.update_queued({ run_id: rest[0], action: rest[1], ...(rest[1] === 'edit' ? { message: rest.slice(2).join(' ') } : {}) }))
    case 'answer':
    {
      // The answers, or { answers } as dsh_answer takes them.
      // A goal round's question belongs to the session: --session <id> instead of a run_id.
      const bySession = flags.session
      if (bySession ? !rest[0] : !rest[0] || /^[[{]/.test(rest[0])) throw new Error(`Usage: dsh-baton answer <run_id> '<answers JSON>', or dsh-baton answer --session <session_id> '<answers JSON>'`)
      const given = JSON.parse(rest.slice(bySession ? 0 : 1).join(' '))
      return print(await core.api.answer({ ...(Array.isArray(given) ? { answers: given } : given), ...(bySession ? { session_id: bySession } : { run_id: rest[0] }) }))
    }
    case 'trace': {
      const target = flags.session ? { session_id: flags.session } : { run_id: rest.shift() }
      if (rest.length > 1) throw new Error('Use trace <run_id> [view] or trace --session <id> [view]')
      const options = { ...target, view: rest[0], id: flags.id, part: flags.part, cursor: flags.cursor }
      for (const k of ['limit', 'bytes', 'turn']) if (flags[k] !== undefined) options[k] = Number(flags[k])
      return print(await core.api.trace(options))
    }
    case 'archive': {
      if (!argv.length || argv.some((id) => id.startsWith('-'))) throw new Error('Usage: dsh-baton archive <session_id> [session_id ...]')
      const result = await core.api.archive_session(argv.length === 1 ? { session_id: argv[0] } : { session_ids: argv })
      if ((result.results ?? [result]).some((r) => !r.archived)) process.exitCode = 1
      return print(result)
    }
    case 'rename':
      return print(await core.api.rename_session({ session_id: rest[0], title: rest.slice(1).join(' ') }))
    case 'rename-workspace':
      // A path (also C:\… on Windows) or a workspace id.
      return print(await core.api.rename_workspace(rest[0]?.startsWith('/') || rest[0]?.startsWith('~') || path.isAbsolute(rest[0] ?? '') ? { path: rest[0], title: rest.slice(1).join(' ') } : { workspace_id: rest[0], title: rest.slice(1).join(' ') }))
    case 'activity':
      return print(await core.api.activity({ session_id: rest[0] }))
    case 'runs':
      return print(await core.api.list_runs({ limit: Number(flags.limit) || 10, session_id: flags.session }))
    default:
      console.error(USAGE)
      process.exitCode = cmd ? 2 : 0
  }
}

main().catch((e) => { console.error(`dsh-baton: ${e.message}`); process.exitCode = 1 })
