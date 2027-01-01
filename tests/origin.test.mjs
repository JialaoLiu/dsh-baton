// The conversation a message came from: how it is found, carried, shown, and opened again.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { origin } from '../src/origin.mjs'
import { originSuffix, targetOf, openOrigin } from '../host/lib/origin.js'

const UUID = '0b6f7d2e-0000-4000-8000-000000000000'
const idFor = (sender, o) => `dsh-baton.${sender}.${UUID}${originSuffix(o)}`
const LOCAL = 'local_e8fe9be0-0000-4000-8000-000000000001', THREAD = '01a28043-0000-7000-8000-000000000001'

test('each client: the conversation id and the name its app shows', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshb-origin-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'sessions'))
  fs.writeFileSync(path.join(dir, 'sessions', '4242.json'), JSON.stringify({ pid: 4242, sessionId: 'aff0ac60', hostSessionId: LOCAL, name: '  改登录页\n二 ' }))
  fs.writeFileSync(path.join(dir, 'sessions', '4243.json'), JSON.stringify({ pid: 4243, sessionId: 'bbb', name: 'terminal' }))
  const claude = (env) => origin('claude', { env: { CLAUDE_CONFIG_DIR: dir, ...env } })
  assert.deepEqual(claude({ DSH_BATON_CLIENT_PID: '4242' }), { id: LOCAL, name: '改登录页 二' })
  assert.deepEqual(claude({ CLAUDE_CODE_SESSION_ID: 'bbb' }), { id: 'bbb', name: 'terminal' })
  assert.deepEqual(claude({ CLAUDE_CODE_SESSION_ID: 'gone' }), { id: 'gone' })
  assert.equal(claude({}), undefined)
  fs.writeFileSync(path.join(dir, 'session_index.jsonl'), [{ id: THREAD, thread_name: '旧名' }, { id: 'x', thread_name: '别的' }, { id: THREAD, thread_name: '新名' }].map((x) => JSON.stringify(x)).join('\n') + '\n{"id":"' + THREAD)
  const env = { CODEX_HOME: dir }
  assert.deepEqual(origin('codex', { meta: { threadId: THREAD }, env }), { id: THREAD, name: '新名' })
  assert.deepEqual(origin('codex', { meta: { 'x-codex-turn-metadata': { thread_id: 'y-1' } }, env }), { id: 'y-1' })
  assert.equal(origin('codex', { meta: {}, env }), undefined)
  assert.equal(origin('dot', { env }), undefined)
  assert.equal([...origin('claude', { env: { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_SESSION_ID: 'bbb' } }).name].length <= 60, true)
})

test('a click opens that conversation and nothing a page could make up', async () => {
  assert.deepEqual(targetOf(idFor('claude', { id: LOCAL, name: '名' })), { url: `claude://code/continue?session=${LOCAL}` })
  assert.deepEqual(targetOf(idFor('codex', { id: THREAD })), { url: `codex://threads/${THREAD}` })
  assert.deepEqual(targetOf(idFor('antigravity', { id: 'abc' })), { app: 'Antigravity' })
  assert.throws(() => targetOf(idFor('claude', { id: 'bbb' })), /not in the Claude desktop app/)
  for (const bad of [idFor('claude'), idFor('dot', { id: LOCAL }), 'https://example.com', '', null, `dsh-baton.codex.${UUID}.${Buffer.from('["../x?y=1"]').toString('base64url')}`]) assert.throws(() => targetOf(bad), /does not say/)
  assert.equal(originSuffix({ id: 'a b' }), ''); assert.equal(originSuffix('x'), ''); assert.equal(originSuffix(undefined), '')
  const ran = [], start = async (...a) => { ran.push(a) }
  await openOrigin(idFor('codex', { id: THREAD }), { platform: 'darwin', start })
  await openOrigin(idFor('antigravity', { id: 'abc' }), { platform: 'darwin', start })
  await openOrigin(idFor('claude', { id: LOCAL }), { platform: 'win32', start })
  assert.deepEqual(ran, [['open', [`codex://threads/${THREAD}`]], ['open', ['-a', 'Antigravity']], ['rundll32.exe', ['url.dll,FileProtocolHandler', `claude://code/continue?session=${LOCAL}`]]])
})

const source = fs.readFileSync(new URL('../host/lib/client.js', import.meta.url), 'utf8')
function label(rpcId) {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
  let mod, words, seat
  const window = { __ModuleLoader__: { load: ({ factory }) => { mod = factory((n) => { if (n === 'react') return { createElement: h, useState: (v) => [v, () => {}], useEffect: () => {} }; throw new Error(n) }) } } }
  vm.runInNewContext(source, { window, atob, TextDecoder, Uint8Array })
  mod.apply({ effect: (f) => f(), locale: { register: (_, d) => { words = d.zh }, bind: () => (k, v = {}) => words[k].replace(/\{(\w+)\}/g, (_, x) => v[x]) },
    slots: { entries: () => [], register: (o, c) => { if (o.name === 'conversation.chat.user.before') seat = { o, c } }, inject: (k, f) => { const r = f(); if (r?.[Symbol.iterator]) for (const _ of r); } } })
  const matched = seat.o.select({ source: { rpcId } })
  const flat = (n) => (n == null || typeof n === 'boolean' ? [] : typeof n !== 'object' ? [String(n)] : Array.isArray(n) ? n.flatMap(flat) : typeof n.type === 'function' ? flat(n.type(n.props)) : [...(n.type === 'button' ? [`[${n.props.title}]`] : []), ...flat(n.children)])
  return matched ? flat(seat.c({ matched })).join('') : null
}
test('the label names the conversation; an older message keeps the old words', () => {
  assert.equal(label(idFor('claude', { id: LOCAL, name: 'Mac端dsh-baton' })), '由 Claude 从[在 Claude 里打开这个对话]Mac端dsh-baton发来')
  assert.equal(label(idFor('codex', { id: THREAD })), '由 ChatGPT 从[在 ChatGPT 里打开这个对话]另一个聊天发来')
  assert.match(label(idFor('antigravity', { id: 'abc', name: '比图' })), /^由 Antigravity 从\[打开 Antigravity，.*\]比图发来$/)
  assert.equal(label(idFor('claude', { id: 'bbb', name: 'terminal' })), '由 Claude 从terminal发来')
  assert.equal(label(idFor('claude')), '由 Claude 从另一个聊天发送')
  assert.equal(label(`dsh-baton.claude.${UUID}.@@`), '由 Claude 从另一个聊天发送')
  assert.equal(label('something-else'), null)
})
