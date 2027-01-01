// The browser half's sender label, against a fake slot registry shaped like Harness's:
// up to 0.2.1 the label wraps the user renderer; from 0.2.2 it sits in the chat's seat above
// user messages (conversation.chat.user.before), and steering messages keep the wrapper.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.join(here, '..', 'host', 'lib', 'client.js'), 'utf8')

const SLOT = 'conversation.chat.node'
const BEFORE = 'conversation.chat.user.before'
const h = (type, props, ...children) => ({ type, props: props ?? {}, children })

function load() {
  let mod
  const window = { __ModuleLoader__: { load: ({ factory }) => { mod = factory(require) } } }
  function require(name) {
    if (name === 'react') return { createElement: h, useState: (v) => [v, () => {}], useEffect: () => {} }
    throw new Error(`no ${name}`)
  }
  vm.runInNewContext(source, { window })
  return mod
}

// A registry where `declared` slots exist; the chat's own entries are registered first.
function harness({ seat }) {
  const entries = new Map()
  const declared = new Set([SLOT, 'plugins.bundle.activation', 'plugins.bundle.config'])
  const add = (options, component) => {
    const list = entries.get(options.name) ?? []
    list.push({ options, component, children: options.children })
    entries.set(options.name, list)
  }
  const Shipped = (props) => h('bubble', props)
  add({ name: SLOT, key: 'user', ...(seat ? { children: { [BEFORE]: { kind: 'chain', scope: 'session' } } } : {}) }, Shipped)
  add({ name: SLOT, key: 'steering' }, Shipped)
  if (seat) declared.add(BEFORE)
  const ctx = {
    effect: (fn) => fn(),
    locale: { register: () => {}, bind: () => (key, vars) => `${key}:${vars?.name ?? ''}` },
    slots: {
      inject(key, callback) {
        if (!declared.has(key)) return
        const out = callback()
        if (out && typeof out[Symbol.iterator] === 'function' && !out.options) for (const _ of out);
      },
      register(options, component) { add(options, component); return options },
      entries: (key) => entries.get(key) ?? [],
    },
  }
  return { ctx, entries, Shipped }
}

const ours = (list) => list.filter((e) => e.options.priority === -100)
const node = (kind, rpcId) => ({ kind, data: { source: { kind: 'user', ...(rpcId ? { rpcId } : {}) } } })
const RPC = 'dsh-baton.claude.0b6f7d2e-0000-4000-8000-000000000000'

test('Harness up to 0.2.1: both user and steering messages are wrapped and labelled', () => {
  const mod = load()
  const { ctx, entries, Shipped } = harness({ seat: false })
  mod.apply(ctx)
  assert.deepEqual(ours(entries.get(SLOT)).map((e) => e.options.key), ['user', 'steering'])
  assert.equal(entries.get(BEFORE), undefined)
  const wrap = ours(entries.get(SLOT))[0].component
  const out = wrap({ node: node('user', RPC) })
  assert.equal(out.type, 'div')
  assert.match(JSON.stringify(out.children[0]), /sentFrom:Claude/)
  assert.equal(wrap({ node: node('user') }).type, Shipped)
})

test('Harness 0.2.2: the label sits in the seat above user messages; steering keeps the wrapper', () => {
  const mod = load()
  const { ctx, entries } = harness({ seat: true })
  mod.apply(ctx)
  assert.deepEqual(ours(entries.get(SLOT)).map((e) => e.options.key), ['steering'])
  const [seat] = entries.get(BEFORE)
  assert.equal(seat.options.select({ source: { rpcId: RPC }, kind: 'user' }), RPC)
  assert.equal(seat.options.select({ source: { kind: 'user' }, kind: 'user' }), null)
  assert.equal(seat.options.select({ source: { rpcId: 'dsh-bridge.codex.x' } }), 'dsh-bridge.codex.x')
  assert.match(JSON.stringify(seat.component({ matched: 'codex' })), /sentFrom:ChatGPT/)
  // Dot, through the command line: shown as ChatGPT, as Codex is, with the same mark.
  assert.equal(seat.options.select({ source: { rpcId: 'dsh-baton.dot.x' } }), 'dsh-baton.dot.x')
  const dot = JSON.stringify(seat.component({ matched: 'dot' }))
  assert.match(dot, /sentFrom:ChatGPT"/)
  // The label's first child is its Icon: drawn, Dot's is Codex's ChatGPT mark.
  const icon = (sender) => { const label = seat.component({ matched: sender }); const div = typeof label.type === 'function' ? label.type(label.props) : label; const i = div.children[0]; return JSON.stringify(i.type(i.props)) }
  assert.equal(icon('dot'), icon('codex'), 'the ChatGPT mark')
})

test('a wrapped renderer in Harness 0.2.2 gets a chain renderer that draws nothing', () => {
  const mod = load()
  const { ctx, entries, Shipped } = harness({ seat: true })
  mod.apply(ctx)
  const steer = ours(entries.get(SLOT))[0].component
  const out = steer({ node: node('steering', RPC) })
  const inner = out.children[1]
  assert.equal(inner.type, Shipped)
  assert.equal(typeof inner.props.renderSlotChain, 'function')
  assert.equal(inner.props.renderSlotChain(), null)
  const own = () => 'own'
  assert.equal(steer({ node: node('steering'), renderSlotChain: own }).props.renderSlotChain, own)
})

// The Plugins page after a registration, in Chinese: its text and whether it offers another try.
function page(registration) {
  let mod
  let first = true
  const useState = (v) => { const use = first && v === null; first = false; return [use ? registration : v, () => {}] }
  const window = { __ModuleLoader__: { load: ({ factory }) => { mod = factory((name) => {
    if (name === 'react') return { createElement: h, useState, useEffect: () => {}, useRef: () => ({}) }
    throw new Error(`no ${name}`)
  }) } } }
  vm.runInNewContext(source, { window })
  let words
  const { ctx, entries } = harness({ seat: true })
  ctx.locale = { register: (_, d) => { words = d.zh }, bind: () => (key, vars = {}) => words[key].replace(/\{(\w+)\}/g, (_, k) => vars[k]) }
  mod.apply(ctx)
  const tree = entries.get('plugins.bundle.config')[0].component({ view: 'details' })
  const flat = (n) => (n == null || typeof n === 'boolean' ? [] : typeof n !== 'object' ? [String(n)] : Array.isArray(n) ? n.flatMap(flat)
    : typeof n.type === 'function' && n.props.retry ? flat(n.type(n.props)) : typeof n.type === 'function' ? [] : [...(n.props['data-dsh-baton-retry'] === '' ? ['<button>'] : []), ...flat(n.children)])
  const text = flat(tree).join('|')
  return { text, button: text.includes('<button>') }
}

test('a failed registration says why and offers another try, never a terminal command', () => {
  const client = (id, label, state, more) => ({ id, label, state, ...more })
  const claude = client('claude', 'Claude Code', 'registered')
  const cases = [
    [{ state: 'done', ok: false, error: 'EPERM: rename', clients: [] }, /没能自动注册 MCP：EPERM: rename。点“再试一次”/],
    [{ state: 'done', ok: false, error: 'no-clients', clients: [] }, /装好其中一个并打开一次/],
    [{ state: 'done', ok: false, error: 'no-server', clients: [] }, /重新添加一次/],
    [{ state: 'done', ok: false, error: null, clients: [claude, client('codex', 'Codex', 'failed', { error: 'EBUSY' })] }, /已为 Claude Code 注册.*Codex 没能注册：EBUSY。点“再试一次”/],
    [{ state: 'done', ok: false, error: null, clients: [client('claude', 'Claude Code', 'failed', { error: 'bad-json', file: '/h/.claude.json' })] }, /\/h\/\.claude\.json 不是有效的 JSON/],
    [{ state: 'done', ok: true, updateError: 'EPERM', clients: [claude] }, /现在用的还是之前那一版：EPERM。点/],
    [{ state: 'unknown' }, /退出 Harness 再打开/],
  ]
  for (const [registration, expected] of cases) {
    const { text, button } = page(registration)
    assert.match(text, expected)
    assert.equal(button, true, text)
    assert.doesNotMatch(text, /npx|终端/)
  }
  assert.equal(page({ state: 'done', ok: true, clients: [claude] }).button, false)
  assert.equal(page(null).button, false)
})
