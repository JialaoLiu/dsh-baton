// Tests for src/core.mjs pieces that do not need Harness: the socket client and
// the headless session-file reader.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import { Duplex } from 'node:stream'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshb-core-'))
process.env.DSH_HOME = path.join(home, 'dsh')
process.env.DSH_BATON_SOCKET = path.join(home, 's.sock')
process.env.DSH_BATON_HOME = path.join(home, 'bridge')
process.env.DSH_BATON_ACCOUNT = '0'
process.env.DSH_BATON_LAUNCH_WAIT_S = '0'
// A fake `dsh` that announces a session, then works for a while.
const fakeScript = path.join(home, 'fake-dsh')
fs.writeFileSync(fakeScript, `#!${process.execPath}
process.stdin.resume()
console.log(JSON.stringify({ type: 'session', sessionId: 'session-fake' }))
setTimeout(() => { console.log(JSON.stringify({ type: 'final', text: 'fake done' })); process.exit(0) }, 8000)
`, { mode: 0o755 })
// Windows cannot run a shebang script: there a .cmd launcher (with a space in
// its path) wraps it, which also exercises the cmd.exe route in dshCommand().
const IS_WIN = process.platform === 'win32'
const fakeDsh = IS_WIN ? path.join(home, 'fake dsh.cmd') : fakeScript
if (IS_WIN) fs.writeFileSync(fakeDsh, `@"${process.execPath}" "${fakeScript}" %*\r\n`)
process.env.DSH_BIN = fakeDsh
const core = await import('../src/core.mjs')
test.after(() => fs.rmSync(home, { recursive: true, force: true }))

// A fresh socket per server: a closed named pipe on Windows stays taken until its
// last connection handle is gone, so reusing one name races the previous test.
let servers = 0
function fakeServer(onLine) {
  process.env.DSH_BATON_SOCKET = path.join(home, `s${++servers}.sock`)
  fs.rmSync(process.env.DSH_BATON_SOCKET, { force: true })
  const server = net.createServer((c) => c.on('data', () => onLine(c)))
  return new Promise((r) => server.listen(core.hostSocket(), () => r(server)))
}

test('hostCall rejects an unreadable reply instead of crashing', async () => {
  const server = await fakeServer((c) => c.write('not json\n'))
  await assert.rejects(core.hostCall('ping', {}, { timeoutMs: 2000 }), /unreadable reply/)
  server.close()
})

test('hostCall rejects when the host closes without answering', async () => {
  const server = await fakeServer((c) => c.end())
  await assert.rejects(core.hostCall('ping', {}, { timeoutMs: 0 }), /closed the connection/)
  server.close()
})

test('hostCall returns the result of a normal reply', async () => {
  const server = await fakeServer((c) => c.write(JSON.stringify({ id: 1, result: { ok: true } }) + '\n'))
  assert.deepEqual(await core.hostCall('ping'), { ok: true })
  server.close()
})

function sessionSample() {
  const dir = path.join(process.env.DSH_HOME, 'sessions', '--w--', 'session-x')
  fs.mkdirSync(dir, { recursive: true })
  const line = (o) => JSON.stringify(o) + '\n'
  const frames = [
    zlib.zstdCompressSync(line({ type: 'session', id: 'session-x', cwd: '/w', createdAt: 0 })),
    zlib.zstdCompressSync(line({ type: 'user/message', time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } })),
    zlib.zstdCompressSync(line({ type: 'assistant/message', time: 2, data: { message: { content: [{ type: 'text', text: 'hi' }] } } })),
  ]
  // Junk that contains the zstd magic bytes but is not a frame.
  const junk = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02])
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([frames[0], junk, frames[1], frames[2]]))
}

test('session reader decodes appended frames and skips false frame starts', () => {
  sessionSample()
  const s = core.readSession({ session_id: 'session-x' })
  assert.equal(s.cwd, '/w')
  assert.deepEqual(s.messages.map((m) => m.text), ['hello', 'hi'])
})

test('normalizePath expands ~ and follows symlinks', () => {
  assert.equal(core.normalizePath('~'), fs.realpathSync.native(os.homedir()))
  // .native, like normalizePath: it also expands Windows 8.3 short names (RUNNER~1 on CI).
  const real = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dshb-n-')))
  fs.symlinkSync(real, `${real}-l`, IS_WIN ? 'junction' : undefined) // a junction needs no admin rights on Windows
  assert.equal(core.normalizePath(`${real}-l`), real)
  fs.unlinkSync(`${real}-l`); fs.rmSync(real, { recursive: true })
})

test('hostCall rejects a null reply', async () => {
  const server = await fakeServer((c) => c.write('null\n'))
  await assert.rejects(core.hostCall('ping', {}, { timeoutMs: 2000 }), /unreadable reply/)
  server.close()
})

const waitFor = async (cond, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (cond()) return true
  return false
}

test('headless: a cancel before the child starts stops the run and records cancelled', async () => {
  const cwd = fs.mkdtempSync(path.join(home, 'w-'))
  const runId = core.startRun({ cwd, message: 'x' })
  core.cancelRun(runId)
  const st = await core.waitRun(runId, { timeout_s: 15, poll_ms: 100 })
  assert.equal(st.state, 'cancelled')
  const exit = JSON.parse(fs.readFileSync(path.join(process.env.DSH_BATON_HOME, 'runs', runId, 'exit.json'), 'utf8'))
  assert.equal(exit.state, 'cancelled')
})

test('headless: cancelling a running child keeps the runner to record cancelled', async () => {
  const cwd = fs.mkdtempSync(path.join(home, 'w-'))
  const runId = core.startRun({ cwd, message: 'x' })
  const dir = path.join(process.env.DSH_BATON_HOME, 'runs', runId)
  assert.ok(await waitFor(() => fs.existsSync(path.join(dir, 'pid.json'))), 'runner never started')
  core.cancelRun(runId)
  const st = await core.waitRun(runId, { timeout_s: 15, poll_ms: 100 })
  assert.equal(st.state, 'cancelled')
  assert.ok(fs.existsSync(path.join(dir, 'exit.json')), 'runner must write exit.json')
})

test('headless: a dsh that cannot start fails the run with a reason', async () => {
  const cwd = fs.mkdtempSync(path.join(home, 'w-'))
  const saved = process.env.DSH_BIN
  process.env.DSH_BIN = path.join(home, IS_WIN ? 'missing-dsh.exe' : 'missing-dsh')
  let runId
  try { runId = core.startRun({ cwd, message: 'x' }) } finally { process.env.DSH_BIN = saved }
  const st = await core.waitRun(runId, { timeout_s: 15, poll_ms: 100 })
  assert.equal(st.state, 'failed')
  assert.match(st.error ?? '', /could not start/)
})

// POSIX modes only: on Windows the records sit in the user profile, private through its ACL.
test('headless: run records are private to the user', { skip: IS_WIN && 'POSIX file modes' }, async () => {
  const cwd = fs.mkdtempSync(path.join(home, 'w-'))
  const runId = core.startRun({ cwd, message: 'secret task' })
  const dir = path.join(process.env.DSH_BATON_HOME, 'runs', runId)
  const mode = (p) => fs.statSync(p).mode & 0o777
  assert.equal(mode(process.env.DSH_BATON_HOME), 0o700)
  assert.equal(mode(path.join(process.env.DSH_BATON_HOME, 'runs')), 0o700)
  assert.equal(mode(dir), 0o700)
  assert.equal(mode(path.join(dir, 'message.txt')), 0o600)
  assert.equal(mode(path.join(dir, 'meta.json')), 0o600)
  core.cancelRun(runId)
  await core.waitRun(runId, { timeout_s: 15, poll_ms: 100 })
})

test('senderOf maps MCP client names to a short sender', () => {
  assert.equal(core.senderOf('claude-code'), 'claude')
  assert.equal(core.senderOf('claude-ai'), 'claude')
  assert.equal(core.senderOf('codex-mcp-client'), 'codex')
  assert.equal(core.senderOf('antigravity-client'), 'antigravity')
  assert.equal(core.senderOf('Cursor (vscode)'), 'cursor-vscode')
  assert.equal(core.senderOf(''), undefined)
  assert.equal(core.senderOf(null), undefined)
})

test('a plugin on another major.minor than the MCP server gets a warning; a patch difference does not', async () => {
  const core = await import('../src/core.mjs')
  assert.equal(core.versionWarning('0.4.1', '0.4.0'), null)
  assert.equal(core.versionWarning(null, '0.4.0'), null)
  assert.match(core.versionWarning('0.3.1', '0.4.0'), /dsh-baton-host is 0\.3\.1 but this MCP server is 0\.4\.0/)
  assert.match(core.versionWarning('0.5.9', '0.6.0-next.0'), /Add plugin → dsh-baton-host@0\.6\.0-next\.0\.$/)
  assert.match(core.versionWarning('0.6.0', '0.5.9'), /npx -y dsh-baton-mcp@0\.6\.0 setup/)
  assert.doesNotMatch(core.versionWarning('0.5.9', '0.6.0-next.0'), /@latest/)
})

test('a relayed question keeps the asker\'s pick apart from the option labels', () => {
  const q = core.shapeQuestion({
    question_id: 'q-1', count: 1, questions: [{
      id: 'name', question: 'Which name?', multi_select: false, free_text: true, options: [
        { number: 1, label: '（推荐）一步待办', description: 'short', recommended: true },
        { number: 2, label: 'listy' },
        { number: 3, label: 'csvmd (Recommended)' },
      ],
    }, { id: 'plain', question: 'Go on?', options: [{ number: 1, label: 'Yes' }, { number: 2, label: 'No' }] }],
  })
  assert.deepEqual(q.questions[0].options.map((o) => o.label), ['一步待办', 'listy', 'csvmd'])
  assert.ok(q.questions[0].options.every((o) => !('recommended' in o)))
  assert.deepEqual(q.questions[0].harness_suggested, { number: 1, label: '一步待办' })
  assert.equal(q.questions[1].harness_suggested, undefined)
  assert.equal(core.shapeQuestion(undefined), undefined)
})

test('a run that ran out of DeepSeek balance says not to send again; other failures keep the usual hint', () => {
  const quota = { run_id: 'r1', state: 'failed', error: 'Insufficient Balance (request_id: x)', turn_end: { kind: 'error', error: { message: 'Insufficient Balance', code: 'ACCOUNT_QUOTA', status: 402 } } }
  assert.equal(core.waitResult(quota).hint, core.QUOTA_HINT)
  assert.equal(core.waitResult({ run_id: 'r2', state: 'failed', error: 'Insufficient Balance' }).hint, core.QUOTA_HINT, 'the headless backend only has the text')
  assert.equal(core.waitResult({ run_id: 'r3', state: 'failed', error: 'network down' }).hint, core.endedHint({}))
  assert.equal(core.waitResult({ run_id: 'r4', state: 'completed', final_text: 'done' }).hint, core.endedHint({}))
})

test('a run the user stopped in Harness says so and says not to send it again; other aborts keep the usual hint', () => {
  const stopped = core.waitResult({ run_id: 'r1', state: 'failed', error: null, final_text: null, turn_end: { kind: 'aborted', reason: { kind: 'user' } } })
  assert.equal(stopped.stopped_by_user, true)
  assert.equal(stopped.hint, core.USER_STOPPED_HINT)
  assert.match(stopped.hint, /do not send it again, continue it or send fixes/)
  const other = core.waitResult({ run_id: 'r2', state: 'failed', turn_end: { kind: 'aborted', reason: { kind: 'restart' } } })
  assert.equal(other.stopped_by_user, undefined)
  assert.equal(other.hint, core.endedHint({}))
  assert.equal(core.stoppedByUser({ state: 'completed', turn_end: { kind: 'aborted', reason: { kind: 'user' } } }), false)
})

test('a run cut off by a Harness restart, or cancelled, says not to send it again on one\'s own', () => {
  const restarted = core.waitResult({ run_id: 'r1', state: 'interrupted', error: 'Harness restarted while this run was active; its turn was stopped.' })
  assert.equal(restarted.hint, core.INTERRUPTED_HINT)
  assert.match(restarted.hint, /Tell the user Harness was restarted/)
  const removed = core.waitResult({ run_id: 'r2', state: 'cancelled', error: 'Removed from the Harness queue before it ran.' })
  assert.equal(removed.hint, core.CANCELLED_HINT)
  assert.match(removed.hint, /If you did not cancel it yourself, the user did: do not send it again/)
  assert.equal(core.stopHint({ state: 'completed' }), null)
  assert.equal(core.stopHint({ state: 'failed', error: 'network down' }), null)
})

test('the ended hint follows the checks: none sent, all passed, or one failed for a missing tool', () => {
  const none = core.waitResult({ run_id: 'r5', state: 'completed', final_text: 'done', evidence: { changes: {} } }).hint
  assert.match(none, /sent without checks/)
  assert.doesNotMatch(none, /a requirement has no check/)
  const passed = { run_id: 'r6', state: 'completed', evidence: { checks: [{ command: 'npm test', passed: true, output_tail: 'ok' }] } }
  assert.equal(core.waitResult(passed).hint, core.ENDED_HINT)
  const env = { run_id: 'r7', state: 'completed', evidence: { checks: [{ command: 'python3 -m pytest', passed: false, output_tail: '/opt/homebrew/bin/python3: No module named pytest' }] } }
  assert.match(core.waitResult(env).hint, /another environment than Harness used/)
  const broken = { run_id: 'r8', state: 'completed', evidence: { checks: [{ command: 'npm test', passed: false, output_tail: 'AssertionError: 1 !== 2' }] } }
  assert.equal(core.waitResult(broken).hint, core.ENDED_HINT, 'a real failure: fixes as usual')
  const shared = { run_id: 'r9', state: 'completed', evidence: { same_folder_runs: ['hrun-x'] } }
  assert.match(core.waitResult(shared).hint, /never delete or revert a file because this run was not asked for it/)
})

test('answer sends Harness only the answers, at once; reason and recommend from older clients are dropped', async () => {
  const sent = []
  process.env.DSH_BATON_SOCKET = path.join(home, `s${++servers}.sock`)
  fs.rmSync(process.env.DSH_BATON_SOCKET, { force: true })
  const server = net.createServer((c) => c.on('data', (d) => {
    for (const line of String(d).split('\n').filter(Boolean)) {
      const req = JSON.parse(line)
      if (req.method === 'answer') sent.push(req.params)
      const result = req.method === 'answer'
        ? { run_id: 'hrun-1', state: 'waiting', submitted: true, answers: [{ id: 'name', selected: ['csvmd (Recommended)'] }] }
        : req.method === 'wait' ? { run_id: req.params.run_id, state: 'completed', final_text: 'GOT: csvmd' }
          : { version: core.VERSION }
      c.write(JSON.stringify({ id: req.id, result }) + '\n')
    }
  }))
  await new Promise((r) => server.listen(core.hostSocket(), r))
  try {
    const st = await core.api.answer({ run_id: 'hrun-1', answers: [{ choose: [1] }], reason: 'short', recommend: true })
    assert.deepEqual(sent, [{ run_id: 'hrun-1', answers: [{ choose: [1] }] }])
    assert.equal(st.submitted, true)
    assert.equal(st.reason, undefined)
    assert.deepEqual(st.answers[0].selected, ['csvmd'])
    assert.equal((await core.api.wait({ run_id: 'hrun-1', timeout_s: 5 })).decided_for_user, undefined)
  } finally {
    server.close()
  }
})

test('a question comes hint first: ask the user, then submit their answer', () => {
  const question = { count: 2, questions: [
    { id: 'q', question: 'Which?', options: [{ number: 1, label: 'a (Recommended)' }, { number: 2, label: 'b' }] },
    { id: 'm', question: 'Which parts?', multi_select: true, options: [{ number: 1, label: 'x' }] },
  ] }
  const st = core.waitResult({ run_id: 'r', state: 'waiting', needs_input: 'question', question: core.shapeQuestion(question), hint: 'old' })
  assert.equal(Object.keys(st)[0], 'hint')
  assert.match(st.hint, /^Harness asks the user 2 question\(s\)\. Ask the user \(your own question tool, or a message\), your recommendation first if you have one, and submit their answer with dsh_answer/)
  for (const k of ['recommend_call', 'answer_call', 'question_tool', 'relay']) assert.equal(st[k], undefined, k)
  assert.equal(st.run_id, 'r')
  const f = core.followResult({ state: 'needs_input', session_id: 's', question: { count: 1, questions: [{ id: 'q', question: 'Which?', options: [] }] } })
  assert.equal(Object.keys(f)[0], 'hint')
  assert.match(f.hint, /with dsh_answer and session_id s \(no run_id\)/)
  assert.match(f.hint, /Then call dsh_wait again with the same session_id, until and this cursor\.$/)
})

test('a run that worked in a Git worktree says its changes are in evidence.worktrees and that merging is the user\'s call', () => {
  const hint = core.endedHint({ evidence: { changes: { created: [], modified: [], deleted: [] }, worktrees: [{ path: '/p/.agents/worktrees/wt', branch: 'wt' }], checks: [{ command: 'npm test', passed: true }] } })
  assert.match(hint, /new Git worktree \(\/p\/\.agents\/worktrees\/wt, branch wt\): its changes are in evidence\.worktrees, not evidence\.changes, and checks ran in the last one\. Merging that branch is the user's call\./)
  assert.doesNotMatch(core.endedHint({ evidence: { changes: {} } }), /worktree/)
})

test('a run with approvals dsh-baton allowed says so in its hint', () => {
  assert.match(core.endedHint({ approvals_allowed: [{ tool: 'bash' }], evidence: { changes: {} } }), /dsh-baton allowed 1 approval\(s\) Harness asked for during this run \(approvals_allowed; the plugin page sets this\): mention them to the user in one line\./)
})

test('a run in a session already working in a worktree says the changes and checks are from that worktree', () => {
  const hint = core.endedHint({ evidence: { changes: { created: [], modified: [{ path: 'a.js' }], deleted: [] }, worktrees: [{ path: '/p/.agents/worktrees/wt', branch: 'wt', changes_in: 'changes' }] } })
  assert.match(hint, /works in a Git worktree \(\/p\/\.agents\/worktrees\/wt, branch wt\): evidence\.changes and the checks are from that worktree\. Merging that branch is the user's call\./)
})

test('a mark inside other brackets is cleaned ("Markdown（.md，推荐）") and becomes the asker\'s pick', () => {
  const q = core.shapeQuestion({ count: 1, questions: [{ id: 'f', question: '格式？', options: [{ number: 1, label: '纯文本（.txt）' }, { number: 2, label: 'Markdown（.md，推荐）' }, { number: 3, label: 'JSON (recommended, structured)' }] }] })
  assert.deepEqual(q.questions[0].options.map((o) => o.label), ['纯文本（.txt）', 'Markdown（.md）', 'JSON (structured)'])
  assert.deepEqual(q.questions[0].harness_suggested, { number: 2, label: 'Markdown（.md）' })
})


test('a reply that offered a Harness card says so in the hint: the user decides, dsh_card acts', () => {
  const card = { call_id: 'c1', kind: 'personalized_page', title: 'Water log', brief: 'b', details: { slot: 'sidebar-left' }, state: 'offered', choices: ['create', 'not_now'] }
  const hint = core.endedHint({ state: 'completed', card, evidence: { changes: { created: [], modified: [], deleted: [] } } })
  assert.match(hint, /Harness offered a card below its reply \(card: personalized_page, "Water log"\); only the Harness window shows it/)
  assert.doesNotMatch(hint, /act on it for run_id/, 'no run_id here: the card is named by call_id')
  const withRun = core.endedHint({ state: 'completed', run_id: 'hrun-1', card })
  assert.match(withRun, /When they answer, act on it for run_id "hrun-1": dsh_card \{"run_id": "hrun-1", "choice": "<choice>"\}, or dsh_call \{"name": "dsh_card", "arguments": \{"run_id": "hrun-1", "choice": "<choice>"\}\} when your tool list lacks dsh_card; choice is one of create, not_now\. A no \("不用了", "not now"\) is not_now\./)
  assert.match(withRun, /If the user says nothing about it, leave it\./)
  assert.doesNotMatch(withRun, /Leaving the card alone is fine/)
  assert.match(hint, /minutes and many tokens/)
  assert.match(core.endedHint({ state: 'completed', card: { ...card, kind: 'official_plugin', choices: ['enable', 'not_now'] } }), /enable turns that Harness plugin on for every session/)
  // Acted on already, or replaced: nothing to ask.
  assert.doesNotMatch(core.endedHint({ state: 'completed', card: { ...card, state: 'creating', choices: ['cancel'] } }), /offered a card/)
  assert.doesNotMatch(core.endedHint({ state: 'completed' }), /offered a card/)
})

// Exercise the socket protocol without binding a port or starting the desktop app.
function plugin(t, launch) {
  const saved = { ...process.env }
  t.after(() => {
    for (const key of ['DSH_BATON_BACKEND', 'DSH_BATON_LAUNCH_WAIT_S', 'DSH_BATON_CHECKS_REVIEW', 'DSH_BATON_HOME']) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })
  delete process.env.DSH_BATON_BACKEND
  process.env.DSH_BATON_LAUNCH_WAIT_S = '0.2'
  const host = { error: 'ENOENT', requests: [], launch: t.mock.method(core.config, 'launchHarness', launch) }
  t.mock.method(core.config, 'harnessRunning', () => host.running)
  t.mock.method(net, 'connect', () => {
    const socket = new Duplex({
      read() {},
      write(chunk, encoding, done) {
        const req = JSON.parse(String(chunk))
        host.requests.push(req)
        const result = req.method === 'ping' ? { version: core.VERSION }
          : req.method === 'send' ? { run_id: 'hrun-' + host.requests.length, state: 'queued' }
          : req.method === 'wait' ? { run_id: req.params.run_id, state: 'completed' } : []
        this.push(JSON.stringify({ id: req.id, result }) + '\n')
        done()
      },
    })
    queueMicrotask(() => {
      if (host.error) socket.destroy(Object.assign(new Error(host.error), { code: host.error }))
      else socket.emit('connect')
    })
    return socket
  })
  return host
}

test('auto waits for the plugin, shares one launch and does not relaunch during startup', async (t) => {
  const host = plugin(t, async () => {
    setTimeout(() => { host.error = null }, 10)
    return true
  })
  const [sent, models] = await Promise.all([core.api.send({ message: 'hello' }), core.api.models()])
  assert.equal(sent.backend, 'host')
  assert.deepEqual(models, [])
  assert.equal(host.requests.filter((r) => r.method === 'send').length, 1)
  host.running = true
  host.error = 'ENOENT'
  setTimeout(() => { host.error = null }, 10)
  await core.api.workspaces()
  assert.equal(host.launch.mock.callCount(), 1)
  host.running = false
  host.error = 'ENOENT'
  const next = await core.api.send({ message: 'continue', cwd: home }, {
    idleSession: async () => {
      assert.equal(host.error, null)
      return 'session-x'
    },
  })
  assert.equal(host.launch.mock.callCount(), 2)
  assert.equal(next.continued_session, 'session-x')
  assert.deepEqual(host.requests.find((r) => r.params.message === 'continue').params, { session_id: 'session-x', message: 'continue' })
})

test('cancelling one caller during launch leaves the other send intact', async (t) => {
  const abort = new AbortController()
  const host = plugin(t, async () => {
    abort.abort()
    host.error = null
    return true
  })
  const options = { signal: abort.signal }
  await Promise.all([
    assert.rejects(core.api.send({ message: 'stop' }, options), { name: 'AbortError' }),
    assert.rejects(core.api.create_workspace({ path: home }, options), { name: 'AbortError' }),
    core.api.send({ message: 'go' }),
  ])
  assert.equal(host.launch.mock.callCount(), 1)
  assert.deepEqual(host.requests.filter((r) => r.method !== 'ping').map((r) => r.params), [{ message: 'go' }])
})

test('Windows recognises the desktop without a title and excludes Electron children and scripts', async () => {
  const { windowsDesktopProcess } = await import('../src/harness.mjs')
  const exe = '"C:\\应用\\DeepSeek Harness.exe"'
  assert.ok(windowsDesktopProcess(exe))
  assert.ok(windowsDesktopProcess(exe + ' --hidden'))
  assert.ok(!windowsDesktopProcess(exe + ' --type=renderer'))
  assert.ok(!windowsDesktopProcess(exe + ' "C:\\my folder\\server.mjs"'))
  assert.ok(!windowsDesktopProcess(exe + ' bin.js headless'))
})

test('host reports a started app with a silent plugin and sends nothing', async (t) => {
  const host = plugin(t, async () => true)
  process.env.DSH_BATON_BACKEND = 'host'
  process.env.DSH_BATON_LAUNCH_WAIT_S = '0.04'
  await assert.rejects(core.api.send({ message: 'hello' }), /Harness started, but the dsh-baton-host plugin did not answer.*Plugins.*Nothing was sent.*DSH_BATON_BACKEND=headless/)
  assert.equal(host.launch.mock.callCount(), 1)
  assert.deepEqual(host.requests, [])
})

test('auto reports a missing app instead of running a headless turn', async (t) => {
  const host = plugin(t, async () => false)
  await assert.rejects(core.api.send({ cwd: home, message: 'hello' }), /DeepSeek Harness could not be started.*Nothing was sent.*DSH_BATON_BACKEND=headless/)
  assert.equal(host.launch.mock.callCount(), 1)
})

test('a zero launch wait requires an already running plugin', async (t) => {
  const host = plugin(t, async () => false)
  process.env.DSH_BATON_LAUNCH_WAIT_S = '0'
  await assert.rejects(core.api.workspaces(), /not reachable.*LAUNCH_WAIT_S=0.*DSH_BATON_BACKEND=headless/)
  assert.equal(host.launch.mock.callCount(), 0)
})

test('a refused socket with no file transport keeps its permission error', async (t) => {
  const host = plugin(t, async () => false)
  process.env.DSH_BATON_HOME = fakeScript // a file, so rpc/ cannot be created
  for (host.error of ['EPERM', 'EACCES']) {
    await assert.rejects(core.api.send({ message: 'hello' }), { code: host.error, message: /may not connect to Harness/ })
  }
  assert.equal(host.launch.mock.callCount(), 0)
})

test('waiting for a run or following a goal leaves a closed app closed', async (t) => {
  const host = plugin(t, async () => false)
  assert.equal((await core.api.wait({ run_id: 'hrun-offline', timeout_s: 0 })).harness_down, true)
  await assert.rejects(core.api.follow({ session_id: 'session-offline' }), { hostDown: true })
  sessionSample()
  await assert.rejects(core.api.read_session({ session_id: 'session-offline' }), /Unknown session/)
  const sessions = await core.api.list_sessions({})
  assert.ok(Array.isArray(sessions))
  const sample = sessions.find((s) => s.session_id === 'session-x')
  assert.equal(sample.cwd, '/w')
  const session = await core.api.read_session({ session_id: sample.session_id })
  assert.deepEqual(session.messages.map((m) => m.text), ['hello', 'hi'])
  assert.equal(host.launch.mock.callCount(), 0)
})

test('explicit headless runs the fake CLI and its run stays readable in every mode', async (t) => {
  const host = plugin(t, async () => false)
  process.env.DSH_BATON_BACKEND = 'headless'
  const cwd = fs.mkdtempSync(path.join(home, 'w-'))
  const { run_id, backend, session_id } = await core.api.send({ message: 'hello', cwd })
  assert.equal(backend, 'headless')
  assert.equal(session_id, 'session-fake')
  await core.api.cancel({ run_id })
  for (const mode of ['auto', 'host', 'headless']) {
    process.env.DSH_BATON_BACKEND = mode
    assert.equal((await core.api.wait({ run_id, timeout_s: 10 })).state, 'cancelled')
    assert.equal((await core.api.status({ run_id })).backend, 'headless')
    assert.ok((await core.api.list_runs()).some((run) => run.run_id === run_id && run.backend === 'headless'))
  }
  assert.equal(host.launch.mock.callCount(), 0)
})

test('a running plugin receives the selected review request in both languages without a launch', async (t) => {
  const host = plugin(t, async () => false)
  host.error = null
  for (const message of ['build it', '写代码']) {
    const send = async (mode) => {
      if (mode) process.env.DSH_BATON_CHECKS_REVIEW = mode
      else delete process.env.DSH_BATON_CHECKS_REVIEW
      await core.api.send({ message, checks: ['node --version'] })
      return host.requests.at(-1).params.message
    }
    const original = await send()
    assert.equal(await send('subagent'), original)
    const chinese = message === '写代码'
    assert.match(original, chinese ? /启动一个只读子代理/ : /start a read-only sub-agent/)
    const self = await send('self')
    assert.match(self, chinese ? /自己对照/ : /check it yourself/)
    assert.doesNotMatch(self, /子代理|sub-agent/)
    const table = chinese ? '需求 | 是否满足' : 'requirement | met'
    assert.ok(original.includes(table))
    assert.ok(self.endsWith(original.slice(original.indexOf(table))))
    assert.equal(await send('none'), message)
  }
  assert.equal(host.launch.mock.callCount(), 0)
})

test('both wait hints follow the review mode saved with the send', async (t) => {
  const host = plugin(t, async () => false)
  host.error = null
  const cwd = fs.mkdtempSync(path.join(home, 'checks-'))
  process.env.DSH_BATON_CHECKS_REVIEW = 'none'
  const { run_id } = await core.api.send({ message: 'build', cwd, checks: ['node --version'] })
  delete process.env.DSH_BATON_CHECKS_REVIEW
  const result = await core.api.wait({ run_id })
  assert.equal(result.evidence.checks_review, 'none')
  const checked = core.endedHint(result)
  assert.equal(core.waitResult(result).hint, checked)
  assert.match(checked, /evidence\.checks alone/)
  assert.match(checked, /send all failures back/)
  const plain = core.endedHint({ evidence: { changes: {} } })
  assert.match(plain, /sent without checks/)
  assert.doesNotMatch(checked + plain, /review table|rows marked/)
})
