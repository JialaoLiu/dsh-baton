// dsh-baton ask: send and wait in one command, for a client with a shell but no MCP (ChatGPT's
// Dot). It names its sender with --from and says what to run next on this command line.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.mjs')
const rm = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
const { DSH_BATON_SENDER, DSH_BATON_WAIT_S, ...baseEnv } = process.env

// A fake plugin: answers send and wait as `answer` says, and records what it was asked.
async function withHost(answer, fn) {
  const { socketEndpoint } = await import('../host/lib/socket.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshb-ask-'))
  const sock = path.join(dir, 'h.sock')
  const calls = []
  const server = net.createServer((c) => {
    let buf = ''
    c.on('data', (d) => {
      buf += d
      const i = buf.indexOf('\n')
      if (i < 0) return
      const req = JSON.parse(buf.slice(0, i))
      calls.push(req)
      c.end(JSON.stringify({ id: req.id, result: answer(req) ?? { version: '0' } }) + '\n')
    })
  })
  await new Promise((r) => server.listen(socketEndpoint(sock), r))
  const run = (args, env = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...baseEnv, DSH_BATON_HOME: dir, DSH_BATON_SOCKET: sock, DSH_BATON_BACKEND: 'host', ...env } })
    let out = '', err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('close', (code) => resolve({ code, out, err }))
  })
  try { await fn(run, calls) } finally { server.close(); rm(dir) }
}

const sendOf = (calls) => calls.find((c) => c.method === 'send')?.params

test('ask sends, waits and prints the reply with the command to go on in the same session', async () => {
  await withHost((req) => req.method === 'send' ? { run_id: 'hrun-a', session_id: 'ses-a', state: 'queued' }
    : req.method === 'wait' ? { run_id: 'hrun-a', state: 'completed', session_id: 'ses-a', final_text: '2' } : null, async (run, calls) => {
    const r = await run(['ask', '--cwd', os.tmpdir(), '--from', 'dot', '1+1?'])
    assert.equal(r.code, 0, r.err)
    const st = JSON.parse(r.out)
    assert.equal(st.final_text, '2')
    assert.equal(st.session_id, 'ses-a')
    assert.match(st.hint, /ask --session ses-a --from dot "<next message>"/, 'the next message is labelled too')
    assert.doesNotMatch(st.hint, /dsh_wait|dsh_answer|dsh_send/, 'no MCP tool names: the client has none')
    assert.equal(sendOf(calls).message, '1+1?')
    assert.equal(sendOf(calls).sender, 'dot', 'shown in Harness as sent by Dot')
    assert.equal(calls.find((c) => c.method === 'wait').params.run_id, 'hrun-a')
    if (process.platform === 'win32') assert.match(st.hint, /PowerShell, put "& "/, 'PowerShell runs a quoted path only after &')
  })
})

test('ask still running at --timeout says to run wait for the same run', async () => {
  await withHost((req) => req.method === 'send' ? { run_id: 'hrun-b', session_id: 'ses-b', state: 'queued' }
    : req.method === 'wait' ? { run_id: 'hrun-b', state: 'running', session_id: 'ses-b', timed_out: true } : null, async (run) => {
    const st = JSON.parse((await run(['ask', '--session', 'ses-b', '--timeout', '5', 'go on'])).out)
    assert.equal(st.timed_out, true)
    assert.match(st.hint, /wait hrun-b/)
    assert.doesNotMatch(st.hint, /dsh_wait/)
  })
})

test('send takes --from; without it DSH_BATON_SENDER names the sender', async () => {
  await withHost((req) => req.method === 'send' ? { run_id: 'hrun-c', session_id: 'ses-c', state: 'queued' } : null, async (run, calls) => {
    await run(['send', '--session', 'ses-c', '--from', 'Dot', 'hi'])
    assert.equal(sendOf(calls).sender, 'dot')
    calls.length = 0
    await run(['send', '--session', 'ses-c', 'hi'], { DSH_BATON_SENDER: 'codex' })
    assert.equal(sendOf(calls).sender, 'codex')
  })
})

test('ask with no message prints its usage and sends nothing', async () => {
  await withHost(() => null, async (run, calls) => {
    const r = await run(['ask', '--cwd', os.tmpdir()])
    assert.equal(r.code, 1)
    assert.match(r.err, /Usage: dsh-baton ask/)
    assert.equal(sendOf(calls), undefined)
  })
})

test('ask --from dot with no folder goes to the fixed ChatGPT_Dot workspace; other senders must name one', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshb-ask-home-'))
  const dotDir = path.join(home, 'ChatGPT_Dot')
  try {
    await withHost((req) => req.method === 'create_workspace' ? { id: 'ws-d', path: req.params.path, title: req.params.title, created: true }
      : req.method === 'send' ? { run_id: 'hrun-d', session_id: 'ses-d', state: 'queued' }
      : req.method === 'wait' ? { run_id: 'hrun-d', state: 'completed', session_id: 'ses-d', final_text: 'ok' } : null, async (run, calls) => {
      const env = { HOME: home, USERPROFILE: home }
      const r = await run(['ask', '--from', 'dot', 'hi'], env)
      assert.equal(r.code, 0, r.err)
      const ws = calls.find((c) => c.method === 'create_workspace').params
      assert.equal(ws.path, dotDir)
      assert.equal(ws.title, 'ChatGPT Dot')
      assert.equal(sendOf(calls).cwd, dotDir)
      calls.length = 0
      const other = await run(['ask', '--from', 'someone', 'hi'], env)
      assert.equal(other.code, 1)
      assert.match(other.err, /needs --cwd/)
      assert.equal(sendOf(calls), undefined)
      calls.length = 0
      await run(['ask', '--from', 'dot', '--session', 'ses-d', 'more'], env)
      assert.equal(calls.some((c) => c.method === 'create_workspace'), false, 'a session it goes on in keeps its folder')
      assert.equal(sendOf(calls).session_id, 'ses-d')
    })
  } finally { rm(home) }
})
