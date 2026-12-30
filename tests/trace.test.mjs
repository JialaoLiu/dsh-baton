import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { trace, liveTrace, receipt, receiptLine, sample } from '../host/lib/trace.js'
import { apply } from '../host/lib/index.js'

const run = { id: 'hrun-a', requestId: 'a', sessionId: 's' }
const content = text => [{ type: 'text', text }]
function fixture() {
  const events = []
  const emit = (type, data) => {
    const e = { seq: events.length + 1, time: Date.now(), type, data }
    events.push(e)
    return e
  }
  const user = rpcId => emit('user/message', { source: { kind: 'user', rpcId } })
  const call = (callId, name, args = {}) => emit('tool/call', { callId, name, arguments: args })
  const result = (toolCallId, value, isError = false, meta = {}) => emit('tool/result', { message: { toolCallId, content: content(value), isError }, meta })
  const query = (view, more) => trace({ events }, run, { view, ...more })
  return { events, emit, user, call, result, query }
}

test('same session, separate runs, PTC error tree, retry, sources and image handles', () => {
  const { emit, user, call, result, query, events } = fixture()
  emit('turn/start', { turn: 1 })
  user('a')
  call('outer', 'run_code')
  const sub = (subCallId, name, value, meta) => emit('tool/ptc-dispatch', {
    arguments: name === 'bash' ? { command: 'npm test' } : {}, subCallId, rootCallId: 'outer', parentCallId: 'outer', name, content: content(value), isError: false, meta,
  })
  emit('tool/ptc-dispatch-start', { rootCallId: 'outer', parentCallId: 'outer', subCallId: 'cmd', name: 'bash', arguments: { command: 'npm test' } })
  sub('cmd', 'bash', 'bad test\n[exit code: 1]\n')
  const retry = sub('retry', 'bash', 'pass')
  sub('search', 'web_search', '', { sources: [{ url: 'https://a.test', title: 'A' }] })
  sub('fetch', 'web_fetch', '', { url: 'https://b.test', statusCode: 200 })
  result('outer', 'error', true)
  call('image', 'screenshot')
  emit('tool/result', { message: { toolCallId: 'image', content: [{ type: 'image', path: '/a.png', data: 'do-not-send' }] } })
  emit('assistant/message', { message: { id: 'reply', content: content('See https://c.test') } })
  emit('turn/end', { turn: 1 })
  const first = query('steps', { limit: 2 })
  emit('turn/start', { turn: 2 })
  user('b')
  call('outer', 'bash')
  result('outer', 'another run https://other.test')
  emit('turn/end', { turn: 2 })
  assert.equal(query('summary').steps, 5) // the run_code around four of them is not one
  assert.equal(query('summary').unsuccessful, 1)
  assert.equal(query('errors').items[0].exit, 1)
  assert.equal(query('errors').items[0].later_ok, 'E' + retry.seq)
  assert.equal(query('item', { id: query('errors').items[0].id }).text, 'bad test\n[exit code: 1]\n')
  assert.deepEqual(query('sources').items.map(i => [i.kind, i.url]), [['retrieved','https://b.test'], ['search','https://a.test'], ['mentioned','https://c.test']])
  assert.equal(query('files').items[0].path, '/a.png')
  assert.doesNotMatch(JSON.stringify(query('item', { id: 'F1' })), /do-not-send/)
  assert.equal(query('steps', { cursor: first.next_cursor }).items.length, 3)
  assert.equal(query('steps').items[0].what, 'npm test')
  assert.throws(() => query('files', { cursor: first.next_cursor }), /cursor/)
  assert.equal(trace({ events }, { ...run, requestId: 'b' }, { view: 'steps' }).items.length, 1)
  assert.equal(trace({ events }, null, { session_id: 's', turn: 2 }).steps, 1)
  assert.ok(trace({ events }, { ...run, requestId: 'gone' }, {}).unavailable)
})

test('94 KiB pages preserve unicode and redact secrets before cutting', () => {
  const { emit, user, call, result, query } = fixture()
  emit('turn/start', { turn: 5 })
  user('a')
  const id = 'E' + call('c', 'bash', { token: 'hidden-key' }).seq
  const prefix = 'a'.repeat(1000), tail = '证据'.repeat(15876)
  result('c', prefix + '\nAuthorization: Bearer private-value\n' + tail, false, { truncated: true })
  let cursor, out = ''
  do {
    const page = query('item', { id, cursor })
    assert.equal(page.redacted, true)
    assert.equal(page.truncated_at_source, true)
    assert.ok(Buffer.byteLength(page.text) <= 1024)
    out += page.text
    cursor = page.next_cursor
  } while (cursor)
  assert.equal(out, prefix + '\nAuthorization: [redacted]\n' + tail)
  assert.doesNotMatch(JSON.stringify(query('steps')) + JSON.stringify(query('item', { id, part: 'args' })), /hidden-key/)
  call('open', 'bash')
  assert.equal(query('summary').missing, 1)
})

const projection = (seq, n) => ({ kind: 'sequenced', asOfSeq: seq, values: { tokenUsage: {
  uncachedInputTokens: n, outputTokens: n, cacheReadTokens: n, cacheWriteTokens: n,
} } })
test('queued and steered receipts freeze at turn end, unavailable projections do not block', async () => {
  let n = 5
  const { user, call, result, emit, events } = fixture()
  const controller = { projections: () => projection(events.at(-1).seq, n) }
  const observe = liveTrace(controller, () => {})
  const a = { ...run, trace: {} }, b = { ...run, requestId: 'b', trace: { shared: true } }
  const send = e => { for (const r of [a, b]) observe(r, e, 2) }
  send(user('other'))
  send(call('early', 'bash'))
  send(result('early', 'previous'))
  assert.equal(receipt(a), undefined)
  n = 10 // used by the turn before: not counted
  send(user('a'))
  await sleep(0)
  n = 100
  send(call('one', 'bash'))
  send(result('one', 'ok'))
  send(user('b'))
  send(call('two', 'bash'))
  send(result('two', '[exit code: 2]'))
  send(emit('turn/end', { turn: 2 }))
  await sleep(0)
  n = 900
  send(emit('turn/end', { turn: 3 }))
  assert.deepEqual(receipt(a), { steps: 2, unsuccessful: 1, shared: true, tokens: { input: 90, output: 90, cache: 180 } })
  assert.equal(receipt(b).steps, 1)
  assert.deepEqual(a.trace.cache, { read: 90, write: 90 })
  // A start read only after the first reply would miss that reply: no number then.
  const late = { ...run, trace: {} }
  let answer
  const slow = liveTrace({ projections: () => answer ? projection(events.at(-1).seq, n) : new Promise(r => { answer = r }) }, () => {})
  slow(late, user('a'), 4)
  const reply = emit('assistant/message', { turn: 4, message: { content: [] } })
  slow(late, reply, 4)
  answer(projection(reply.seq, 500))
  slow(late, emit('turn/end', { turn: 4 }), 4)
  await sleep(5)
  assert.equal(receipt(late).tokens, null)
  assert.equal(await sample({}, 's'), null)
  assert.equal(await sample({ projections: () => new Promise(() => {}) }, 's'), null)
})

test('host socket, direct CLI and MCP by name use the same evidence without reading logs at completion', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-'))
  const sock = path.join(home, 'h.sock')
  Object.assign(process.env, { DSH_BATON_AUTO_REGISTER: '0', DSH_BATON_HOME: home, DSH_BATON_SOCKET: sock, DSH_BATON_BACKEND: 'host' })
  const { hostCall } = await import('../src/harness.mjs')
  const { events, emit, user, call, result } = fixture()
  const handlers = {}, close = []
  let reads = 0, rpc, at = 0
  apply({
    workspaceRegistry: { archivedSessionIds: [] },
    on: (name, fn) => (handlers[name] ??= []).push(fn),
    effect: fn => close.push(fn()), waterfall: async () => [],
    sessionController: {
      prompt: async r => { rpc = r.requestId },
      inspect: async () => { reads++; return { events } },
      projections: async () => projection(at, at * 10),
    },
  })
  t.after(() => { close.forEach(fn => fn?.()); fs.rmSync(home, { recursive: true, force: true }) })
  await sleep(80)
  const { run_id } = await hostCall('send', { session_id: 's', message: 'task' })
  emit('turn/start', { turn: 1 })
  user(rpc)
  const id = 'E' + call('sh', 'bash').seq
  result('sh', 'test\n[exit code: 2]')
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  for (const e of events) {
    at = e.seq
    for (const fn of handlers['session/event']) fn({ id: 's' }, e)
    await sleep(0)
  }
  const done = await hostCall('wait', { run_id, timeout_s: 5 })
  assert.equal(reads, 0)
  assert.equal(done.receipt.unsuccessful, 1)
  assert.equal(done.receipt.tokens.input, 30) // from the message's arrival to the end of the turn
  async function invoke(file, args, input = '') {
    const p = spawn(process.execPath, [path.resolve(import.meta.dirname, '../src', file), ...args])
    let out = '', err = ''
    p.stdout.on('data', b => { out += b })
    p.stderr.on('data', b => { err += b })
    p.stdin.end(input)
    assert.equal((await once(p, 'close'))[0], 0, err)
    return JSON.parse(out)
  }
  const waited = await invoke('cli.mjs', ['wait', run_id])
  assert.equal(waited.receipt, undefined) // the line is in the hint, not twice
  assert.match(waited.hint, /end your reply with this line, translated into the user's language: "1 step · 1 unsuccessful · DSH tokens: 30 new input, 30 output, 60 cached"/)
  const cli = await invoke('cli.mjs', ['trace', run_id, 'item', '--id', id])
  const mcp = await invoke('mcp.mjs', [], JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'dsh_call', arguments: { name: 'dsh_trace', arguments: { run_id, view: 'item', id } } } }) + '\n')
  assert.deepEqual(JSON.parse(mcp.result.content[0].text), cli)
  assert.equal(cli.text, 'test\n[exit code: 2]')
})

test('a steer excludes a tool already underway and its late result', () => {
  const { emit, user, call, result, query } = fixture()
  emit('turn/start', { turn: 4 })
  user('prior')
  call('old', 'bash')
  user('a')
  result('old', 'https://previous.test')
  call('own', 'bash')
  result('own', 'saved /tmp/plot.png')
  emit('turn/end', { turn: 4 })
  assert.equal(query('summary').shared, true)
  assert.deepEqual(query('steps').items.map(r => query('item', { id: r.id }).call_id), ['own'])
  assert.equal(query('sources').items.length, 0)
  assert.equal(query('files').items[0].path, '/tmp/plot.png')
})

test('checks, paths and source links are scoped and read-only, including with missing usage', () => {
  const { emit, user, call, result, events } = fixture()
  emit('turn/start', { turn: 1 })
  user('a')
  call('f', 'web_fetch', { url: 'https://example.test?token=secret123' })
  result('f', 'denied', true, { statusCode: 403 })
  emit('turn/end', { turn: 1 })
  const ev = { changes: { created: ['local.png'] }, checks: [{ passed: false, output_tail: 'api_key=secret123' }] }
  const read = (view, id) => trace({ events }, run, { view, id }, ev)
  assert.equal(read('summary').checks, '0/1')
  assert.equal(read('summary').tokens, null)
  assert.equal(read('files').items[0].path, 'local.png')
  assert.equal(read('sources').items[0].kind, 'fetch_error')
  assert.doesNotMatch(JSON.stringify([read('sources'), read('item','S1'), read('item','C1')]), /secret123/)
  assert.ok(trace({ events }, { ...run, requestId: undefined }, {}).unavailable)
})

test('a page and a file are one row each, the strongest evidence first', () => {
  const { emit, user, call, result, events } = fixture()
  emit('turn/start', { turn: 1 })
  user('a')
  const search = call('s', 'web_search', { queries: ['docs'] })
  result('s', 'x https://in-a-snippet.test', false, { sources: [{ url: 'https://a.test/p#1', title: 'P', snippet: 'long' }, { url: 'https://b.test/#2', title: 'B' }] })
  const fetched = call('f', 'web_fetch', { url: 'https://a.test/p' })
  result('f', 'page https://link-in-page.test', false, { url: 'https://a.test/p', statusCode: 200 })
  call('r', 'read_image', { path: '/w/plot.png' })
  emit('tool/result', { message: { toolCallId: 'r', content: [{ type: 'image' }] }, meta: { path: '/w/plot.png' } })
  emit('assistant/message', { message: { id: 'm', content: content('Read https://a.test/p. Saved /w/plot.png') } })
  emit('turn/end', { turn: 1 })
  const ev = { changes: { created: [{ path: 'plot.png', lines: null }, { path: 'plot.py', lines: 9 }] } }
  const list = view => trace({ events }, run, { view }, ev).items
  assert.deepEqual(list('sources'), [
    { id: 'S1', kind: 'retrieved', url: 'https://a.test/p', title: 'P', omitted: true, steps: ['E' + search.seq, 'E' + fetched.seq], in_answer: true },
    { id: 'S2', kind: 'search', url: 'https://b.test/', title: 'B', steps: ['E' + search.seq] },
  ])
  assert.deepEqual(list('files').map(f => [f.kind, f.path, f.lines, f.in_answer]), [['created', '/w/plot.png', undefined, true], ['created', 'plot.py', 9, undefined]])
})

test('a finished run and a goal that stopped both hand over the numbers as a line to copy; a goal still going does not', async () => {
  const { endedHint, throughGoal, receiptPart, waitResult } = await import('../src/core.mjs')
  const numbers = { steps: 17, unsuccessful: 1, tokens: { input: 4292, output: 911, cache: 1418816 }, files: 1, checks: '2/2' }
  const line = '17 steps · 1 unsuccessful · 1 file changed · checks 2/2 · DSH tokens: 4.3k new input, 911 output, 1.4M cached'
  assert.equal(receiptLine(numbers), line)
  assert.equal(receiptLine({ tokens: null }), '')
  assert.equal(receiptLine({ steps: 12, files: 3, approximate: true, shared: true, tokens: { input: 58700, output: 0, cache: 0 } }),
    '12 steps · ~3 files changed · DSH tokens: 59k new input, 0 output, 0 cached · includes other work in the session')
  const hint = endedHint({ state: 'completed', receipt: numbers })
  assert.ok(hint.includes(`"${line}"`))
  assert.ok(receiptPart(hint).startsWith(' The user cannot see Harness'))
  assert.equal(receiptPart(endedHint({ state: 'completed' })), '')
  // As dsh_wait does it: the run's own result first, then on through its goal.
  const done = waitResult({ run_id: 'hrun-a', state: 'completed', receipt: numbers })
  assert.doesNotMatch(JSON.stringify(done), /"receipt"/)
  const one = throughGoal(done, { state: 'goal_ended', rounds: [{}], hint: 'The goal stopped.' })
  assert.ok(one.hint.includes(line))
  assert.match(throughGoal(done, { state: 'goal_ended', rounds: [{}, {}], hint: 'x' }).hint, /first round only/)
  assert.equal(throughGoal(done, { state: 'report', rounds: [{}], hint: 'x' }).hint, 'x')
})

test('a failed command counts whatever the shell: pwsh, a signal, a timeout; a file that quotes the marker does not', () => {
  const { emit, user, call, result, query } = fixture()
  emit('turn/start', { turn: 1 })
  user('a')
  const run1 = (id, name, out) => { call(id, name, { command: id }); result(id, out) }
  run1('win', 'pwsh', 'FAILED (errors=1)\r\n[exit code: 1]')
  run1('fine', 'pwsh', 'ok\r\n[exit code: 0]')
  run1('killed', 'bash', 'x\n[killed by signal: SIGKILL]')
  run1('slow', 'bash', '[timed out after 120000ms]\n[exit code: null]')
  run1('doc', 'read', 'see [exit code: 1]')
  emit('turn/end', { turn: 1 })
  assert.deepEqual(query('errors').items.map(r => [r.what, r.exit]), [['win', 1], ['killed', undefined], ['slow', undefined]])
  assert.equal(query('summary').unsuccessful, 3)
})
