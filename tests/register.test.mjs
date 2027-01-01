// Registration as the Harness plugin runs it when switched on (src/register.mjs), in a
// throwaway home folder: copy to the app folder, write each client's entry, leave alone
// what is already right.
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { autoRegister, harnessRuntime, bundledNode, findNode, readClaudeEntry, readCodexEntry, editClaudeConfig, editCodexConfig, editAntigravityConfig, codexHookBlockFor, compareVersions, nodeVersionOk, appDigest } from '../src/register.mjs'

const REPO = path.resolve(import.meta.dirname, '..')
const VERSION = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version

// A home with Claude Code and Codex installed, and a package root that looks like the
// dsh-baton-mcp package installed with the plugin (no .git).
function sandbox({ claude = true, codex = true, antigravity = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshb-reg-'))
  const home = path.join(dir, 'home')
  fs.mkdirSync(home)
  if (claude) fs.mkdirSync(path.join(home, '.claude'))
  if (codex) fs.mkdirSync(path.join(home, '.codex'))
  if (antigravity) fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true })
  const pkg = path.join(dir, 'pkg')
  for (const part of ['src', 'host', 'package.json']) fs.cpSync(path.join(REPO, part), path.join(pkg, part), { recursive: true })
  const env = { PATH: '' }
  const app = path.join(home, '.dsh-baton', 'app')
  const run = (opts = {}) => autoRegister({ root: pkg, home, env, app, find: () => process.execPath, ...opts })
  const claudeFile = path.join(home, '.claude.json')
  const codexFile = path.join(home, '.codex', 'config.toml')
  const antigravityFile = path.join(home, '.gemini', 'config', 'mcp_config.json')
  return { dir, home, pkg, app, run, claudeFile, codexFile, antigravityFile, done: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

// Antigravity is left out of the sandbox unless asked for: its "not-installed" is not listed.
const states = (r) => Object.fromEntries(r.clients.filter((c) => !(c.id === 'antigravity' && c.state === 'not-installed')).map((c) => [c.id, c.state]))

test('reads back the entries setup writes', () => {
  const entry = { command: "C:\\Program Files\\nodejs\\node.exe", args: ["C:\\Users\\o'neil\\app\\src\\server.mjs"] }
  assert.deepEqual(readCodexEntry(editCodexConfig('model = "x"\n', entry)), entry)
  assert.deepEqual(readClaudeEntry(editClaudeConfig('{}', entry)), entry)
  assert.equal(readCodexEntry('[mcp_servers.other]\ncommand = "x"\n'), null)
  assert.equal(readClaudeEntry(''), null)
})

test('switching runtimes keeps user settings and changes only the Electron variable', () => {
  const env = { DSH_BATON_BACKEND: 'host', DSH_BATON_WAIT_S: '3540', HTTPS_PROXY: 'http://proxy.example:8080' }
  const json = JSON.stringify({ mcpServers: { 'dsh-baton': { command: 'old', disabled: true, env } } })
  const settings = `startup_timeout_sec = 45
enabled_tools = [
  "dsh_wait",
  "dsh_send",
]
enabled = false`
  const toml = `[mcp_servers."dsh-baton"]
command = 'old'
args = [ # old path with a ]
  'old[1]/server.mjs',
]
${settings}

[mcp_servers.dsh-baton.env]
${Object.entries(env).map(([k, v]) => `${k} = '${v}'`).join('\n')}
`
  const harness = { ...harnessRuntime('DeepSeek Harness.exe'), args: ['server.mjs'] }
  const node = { command: 'node', args: ['server.mjs'] }
  for (const edit of [editClaudeConfig, editAntigravityConfig, editCodexConfig]) {
    const codex = edit === editCodexConfig
    const read = codex ? readCodexEntry : readClaudeEntry
    const first = edit(codex ? toml : json, harness)
    assert.deepEqual(read(first), { ...harness, env: { ...env, ELECTRON_RUN_AS_NODE: '1' } })
    const next = edit(first, node)
    assert.deepEqual(read(next), { ...node, env })
    assert.equal(edit(next, node), next)
    if (codex) {
      assert.ok(next.includes(settings))
      assert.doesNotMatch(next, /old|ELECTRON_RUN_AS_NODE/)
    } else assert.equal(JSON.parse(next).mcpServers['dsh-baton'].disabled, true)
  }
})

test('Codex: an inline env must not be declared twice when switching to Harness', () => {
  const text = `[mcp_servers.dsh-baton]
env = { DSH_BATON_BACKEND = 'host', NO_PROXY = "localhost,example.org" }`
  const next = editCodexConfig(text, { ...harnessRuntime('Harness'), args: ['server.mjs'] })
  assert.doesNotMatch(next, /^env\s*=/m)
  assert.deepEqual(readCodexEntry(next).env, { DSH_BATON_BACKEND: 'host', NO_PROXY: 'localhost,example.org', ELECTRON_RUN_AS_NODE: '1' })
})

test('first switch-on copies the server to the app folder and registers it for both clients', () => {
  const s = sandbox()
  try {
    const r = s.run()
    assert.equal(r.ok, true)
    assert.deepEqual(states(r), { claude: 'registered', codex: 'registered' })
    const script = path.join(s.app, 'src', 'server.mjs')
    assert.ok(fs.existsSync(script))
    assert.deepEqual(readClaudeEntry(fs.readFileSync(s.claudeFile, 'utf8')), { command: process.execPath, args: [script] })
    assert.deepEqual(readCodexEntry(fs.readFileSync(s.codexFile, 'utf8')), { command: process.execPath, args: [script] })
    // Every Harness start runs it again: nothing changes.
    const before = fs.readFileSync(s.claudeFile, 'utf8')
    assert.deepEqual(states(s.run()), { claude: 'unchanged', codex: 'unchanged' })
    assert.equal(fs.readFileSync(s.claudeFile, 'utf8'), before)
  } finally { s.done() }
})

test('Antigravity: registered in ~/.gemini/config/mcp_config.json next to its other servers', () => {
  const s = sandbox({ antigravity: true })
  try {
    // What Antigravity 2.32 had there: an HTTP server of the user's own.
    fs.mkdirSync(path.dirname(s.antigravityFile), { recursive: true })
    const unity = { serverUrl: 'http://127.0.0.1:8080/mcp', type: 'http', disabled: false }
    fs.writeFileSync(s.antigravityFile, JSON.stringify({ mcpServers: { unityMCP: unity, 'dsh-bridge': { command: 'node', args: ['/old/server.mjs'] } } }, null, 2))
    const r = s.run()
    assert.equal(r.ok, true)
    assert.deepEqual(states(r), { claude: 'registered', codex: 'registered', antigravity: 'registered' })
    const cfg = JSON.parse(fs.readFileSync(s.antigravityFile, 'utf8'))
    const script = path.join(s.app, 'src', 'server.mjs')
    assert.deepEqual(cfg.mcpServers['dsh-baton'], { command: process.execPath, args: [script] }, 'no Claude Code "type", no empty env')
    assert.deepEqual(cfg.mcpServers.unityMCP, unity)
    assert.equal(cfg.mcpServers['dsh-bridge'], undefined)
    assert.equal(states(s.run()).antigravity, 'unchanged')
  } finally { s.done() }
  // A config the user broke by hand is left as it is and named, for the plugin page to show.
  const b = sandbox({ antigravity: true })
  try {
    fs.mkdirSync(path.dirname(b.antigravityFile), { recursive: true })
    const broken = '{"mcpServers":{"unityMCP":{"command":"npx"},},}'
    fs.writeFileSync(b.antigravityFile, broken)
    const r = b.run()
    assert.deepEqual(r.clients.find((c) => c.id === 'antigravity'), { id: 'antigravity', label: 'Antigravity', state: 'failed', error: 'bad-json', file: b.antigravityFile })
    assert.equal(fs.readFileSync(b.antigravityFile, 'utf8'), broken)
    assert.equal(states(r).claude, 'registered', 'the others are registered all the same')
  } finally { b.done() }
  // Only the Gemini CLI (no ~/.gemini/antigravity): nothing written there.
  const g = sandbox()
  try {
    fs.mkdirSync(path.join(g.home, '.gemini'))
    const r = g.run()
    assert.equal(r.clients.find((c) => c.id === 'antigravity').state, 'not-installed')
    assert.equal(fs.existsSync(g.antigravityFile), false)
  } finally { g.done() }
  assert.equal(JSON.parse(editAntigravityConfig('{"mcpServers":{"dsh-baton":{"command":"x"}}}', null)).mcpServers['dsh-baton'], undefined, 'setup --remove')
  // setup --remove with nothing of ours there: no file is created, a file is left as it is.
  assert.equal(editAntigravityConfig('', null), '')
  const theirs = '{"mcpServers":{"dsh-bridge":{"command":"x"}}}'
  assert.equal(editAntigravityConfig(theirs, null), theirs)
  // The user's own keys on our entry (turned off in Antigravity) survive a new registration;
  // a file with a byte order mark is still read.
  const off = JSON.parse(editAntigravityConfig('\uFEFF{"mcpServers":{"dsh-baton":{"command":"old","env":{"X":"1"},"disabled":true}}}', { command: 'node', args: ['s.mjs'] }))
  assert.deepEqual(off.mcpServers['dsh-baton'], { disabled: true, command: 'node', args: ['s.mjs'], env: { X: '1' } })
})

test('a working table from before cwd gets it on the next start; a cwd the user set is kept', () => {
  const s = sandbox()
  try {
    s.run()
    const script = path.join(s.app, 'src', 'server.mjs')
    // As 0.6.4 left it: our table, working, without cwd.
    fs.writeFileSync(s.codexFile, `model = "x"\n\n[mcp_servers.dsh-baton]\ncommand = '${process.execPath}'\nargs = ['${script}']\ntool_timeout_sec = 3600\n`)
    assert.deepEqual(states(s.run()), { claude: 'unchanged', codex: 'unchanged' })
    const codex = fs.readFileSync(s.codexFile, 'utf8')
    assert.ok(codex.includes(`[mcp_servers.dsh-baton]\ncwd = '${s.home}'\ncommand = '${process.execPath}'\nargs = ['${script}']\ntool_timeout_sec = 3600`), codex)
    assert.match(codex, /^model = "x"/)
    fs.writeFileSync(s.codexFile, codex.replace(/^cwd = .*$/m, "cwd = '/mine'"))
    s.run()
    assert.match(fs.readFileSync(s.codexFile, 'utf8'), /^cwd = '\/mine'$/m)
    assert.equal(fs.readFileSync(s.codexFile, 'utf8').match(/^cwd =/gm).length, 1)
  } finally { s.done() }
})

test('keeps other servers and a working entry that starts another copy; repairs a broken one', () => {
  const s = sandbox()
  try {
    const clone = path.join(s.dir, 'clone', 'src', 'server.mjs')
    fs.mkdirSync(path.dirname(clone), { recursive: true })
    fs.writeFileSync(clone, '')
    fs.writeFileSync(s.claudeFile, JSON.stringify({ numStartups: 2, mcpServers: { godot: { command: 'g' }, 'dsh-baton': { command: process.execPath, args: [clone] } } }))
    fs.writeFileSync(s.codexFile, `[mcp_servers.dsh-baton]\ncommand = '${process.execPath}'\nargs = ['/gone/server.mjs']\n\n[mcp_servers.other]\ncommand = "o"\n`)
    const r = s.run()
    assert.deepEqual(states(r), { claude: 'kept', codex: 'registered' })
    const claude = JSON.parse(fs.readFileSync(s.claudeFile, 'utf8'))
    assert.equal(claude.mcpServers['dsh-baton'].args[0], clone)
    assert.deepEqual(claude.mcpServers.godot, { command: 'g' })
    const codex = fs.readFileSync(s.codexFile, 'utf8')
    assert.match(codex, /\[mcp_servers\.other\]\ncommand = "o"/)
    assert.equal(readCodexEntry(codex).args[0], path.join(s.app, 'src', 'server.mjs'))
    assert.ok(fs.existsSync(`${s.codexFile}.bak-dsh-baton`), 'a backup of the edited file')
  } finally { s.done() }
})

test('an npx entry from an MCP directory is kept; a bare node with a missing script is repaired', () => {
  const s = sandbox()
  try {
    fs.writeFileSync(s.claudeFile, JSON.stringify({ mcpServers: { 'dsh-baton': { command: 'npx', args: ['-y', 'dsh-baton-mcp'] } } }))
    fs.writeFileSync(s.codexFile, `[mcp_servers.dsh-baton]\ncommand = 'node'\nargs = ['/gone/server.mjs']\n`)
    assert.deepEqual(states(s.run()), { claude: 'kept', codex: 'registered' })
    assert.deepEqual(readClaudeEntry(fs.readFileSync(s.claudeFile, 'utf8')), { command: 'npx', args: ['-y', 'dsh-baton-mcp'] })
  } finally { s.done() }
})

test('a newer server in the app folder is not replaced by an older plugin', () => {
  const s = sandbox()
  try {
    fs.mkdirSync(path.join(s.app, 'src'), { recursive: true })
    fs.writeFileSync(path.join(s.app, 'src', 'server.mjs'), '// newer')
    fs.writeFileSync(path.join(s.app, 'package.json'), JSON.stringify({ version: '99.0.0' }))
    s.run()
    assert.equal(fs.readFileSync(path.join(s.app, 'src', 'server.mjs'), 'utf8'), '// newer')
    fs.writeFileSync(path.join(s.app, 'package.json'), JSON.stringify({ version: '0.0.1' }))
    s.run()
    assert.notEqual(fs.readFileSync(path.join(s.app, 'src', 'server.mjs'), 'utf8'), '// newer')
  } finally { s.done() }
})

test('the same version with other files is copied again; the same files are left alone', () => {
  const s = sandbox()
  try {
    s.run()
    const server = path.join(s.app, 'src', 'server.mjs')
    const pkg = path.join(s.app, 'package.json')
    const stamp = fs.statSync(pkg).mtimeMs
    s.run()
    assert.equal(fs.statSync(pkg).mtimeMs, stamp) // nothing changed: no copy, no reload
    fs.writeFileSync(server, '// stale build of this version')
    s.run()
    assert.notEqual(fs.readFileSync(server, 'utf8'), '// stale build of this version')
  } finally { s.done() }
})

test('a git checkout is registered where it is, without a copy', () => {
  const s = sandbox()
  try {
    fs.mkdirSync(path.join(s.pkg, '.git'))
    s.run()
    assert.equal(readClaudeEntry(fs.readFileSync(s.claudeFile, 'utf8')).args[0], path.join(s.pkg, 'src', 'server.mjs'))
    assert.equal(fs.existsSync(s.app), false)
  } finally { s.done() }
})

test('the Node.js inside Harness comes before the app binary, and old entries move to it', () => {
  const s = sandbox({ antigravity: true })
  try {
    const exe = path.join(s.dir, 'DeepSeek Harness')
    const inside = path.join(s.dir, 'node')
    fs.writeFileSync(exe, ''); fs.writeFileSync(inside, '')
    const script = path.join(s.app, 'src', 'server.mjs')
    const old = { find: () => null, fallback: harnessRuntime(exe) }
    const now = { ...old, bundled: () => inside }
    const entries = () => [readClaudeEntry(fs.readFileSync(s.claudeFile, 'utf8')), readCodexEntry(fs.readFileSync(s.codexFile, 'utf8')), readClaudeEntry(fs.readFileSync(s.antigravityFile, 'utf8'))]
    // As 0.7.1 wrote them, with a setting of the user's in one.
    assert.equal(s.run(old).runtime, 'harness')
    const mine = JSON.parse(fs.readFileSync(s.claudeFile, 'utf8'))
    mine.mcpServers['dsh-baton'].env.DSH_BATON_BACKEND = 'host'
    fs.writeFileSync(s.claudeFile, JSON.stringify(mine))
    const r = s.run(now)
    assert.equal(r.runtime, 'node')
    assert.deepEqual(states(r), { claude: 'registered', codex: 'registered', antigravity: 'registered' })
    assert.deepEqual(entries(), [{ command: inside, args: [script], env: { DSH_BATON_BACKEND: 'host' } }, { command: inside, args: [script] }, { command: inside, args: [script] }])
    assert.deepEqual(states(s.run(now)), { claude: 'unchanged', codex: 'unchanged', antigravity: 'unchanged' })
    // An entry that starts another copy keeps that copy.
    const clone = path.join(s.pkg, 'src', 'server.mjs')
    fs.writeFileSync(s.codexFile, editCodexConfig('', { ...harnessRuntime(exe), args: [clone] }))
    s.run(now)
    assert.deepEqual(readCodexEntry(fs.readFileSync(s.codexFile, 'utf8')), { command: inside, args: [clone] })
    // The user's own Node.js still comes first.
    fs.rmSync(s.codexFile)
    s.run({ ...now, find: () => process.execPath })
    assert.equal(readCodexEntry(fs.readFileSync(s.codexFile, 'utf8')).command, process.execPath)
  } finally { s.done() }
})

test('finds the Node.js inside the Harness app', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshb-bundled-'))
  try {
    const win = process.platform === 'win32'
    const mac = process.platform === 'darwin'
    const exe = mac ? path.join(dir, 'Contents', 'MacOS', 'DeepSeek Harness') : path.join(dir, 'DeepSeek Harness.exe')
    const node = path.join(dir, ...(mac ? ['Contents', 'Resources'] : ['resources']), 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', win ? 'node.exe' : 'node')
    assert.equal(bundledNode(exe, { version: () => 'v24.22.3' }), null)
    fs.mkdirSync(path.dirname(node), { recursive: true })
    fs.writeFileSync(node, '')
    assert.equal(bundledNode(exe, { version: () => 'v24.22.3' }), node)
    // Too old, or it does not run.
    assert.equal(bundledNode(exe, { version: () => 'v20.1.0' }), null)
    assert.equal(bundledNode(exe, { version: () => '' }), null)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('without any plain Node.js, the server runs on Harness in Node mode', () => {
  const s = sandbox()
  try {
    const exe = path.join(s.dir, 'DeepSeek Harness')
    fs.writeFileSync(exe, '')
    const r = s.run({ find: () => null, fallback: harnessRuntime(exe) })
    assert.equal(r.ok, true)
    assert.equal(r.runtime, 'harness')
    const script = path.join(s.app, 'src', 'server.mjs')
    const claude = JSON.parse(fs.readFileSync(s.claudeFile, 'utf8')).mcpServers['dsh-baton']
    assert.deepEqual(claude, { type: 'stdio', command: exe, args: [script], env: { ELECTRON_RUN_AS_NODE: '1' } })
    const codex = fs.readFileSync(s.codexFile, 'utf8')
    assert.deepEqual(readCodexEntry(codex), { command: exe, args: [script], env: { ELECTRON_RUN_AS_NODE: '1' } })
    assert.match(codex, /\[mcp_servers\.dsh-baton\.env\]\nELECTRON_RUN_AS_NODE = '1'\n(\n# dsh-baton: wakes Codex|$)/)
    // A later run finds it working and leaves it, and switching to Node clears the launcher setting.
    assert.deepEqual(states(s.run({ find: () => null, fallback: harnessRuntime(exe) })), { claude: 'unchanged', codex: 'unchanged' })
    assert.doesNotMatch(editCodexConfig(codex, { command: '/n', args: ['/s'] }), /ELECTRON_RUN_AS_NODE/)
    // Without Node mode, Harness's binary would open the app: such an entry is rewritten.
    fs.writeFileSync(s.codexFile, editCodexConfig('', { command: exe, args: [script] }))
    assert.equal(states(s.run({ find: () => null, fallback: harnessRuntime(exe) })).codex, 'registered')
    assert.equal(readCodexEntry(fs.readFileSync(s.codexFile, 'utf8')).env.ELECTRON_RUN_AS_NODE, '1')
    // The user's own Node.js still comes first.
    fs.rmSync(s.claudeFile); fs.rmSync(s.codexFile)
    assert.equal(s.run({ fallback: harnessRuntime(exe) }).runtime, 'node')
  } finally { s.done() }
})

test('says why when it cannot register: no Node.js, no clients', () => {
  let s = sandbox()
  try {
    const r = s.run({ find: () => null })
    assert.equal(r.ok, false)
    assert.equal(r.error, 'no-node')
    assert.deepEqual(states(r), { claude: 'failed', codex: 'failed' })
    assert.equal(fs.existsSync(s.claudeFile), false)
  } finally { s.done() }
  s = sandbox({ claude: false, codex: false })
  try {
    const r = s.run()
    assert.equal(r.ok, false)
    assert.equal(r.error, 'no-clients')
    assert.deepEqual(states(r), { claude: 'not-installed', codex: 'not-installed' })
  } finally { s.done() }
  s = sandbox({ codex: false })
  try {
    const r = s.run()
    assert.equal(r.ok, true, 'one client is enough')
    assert.deepEqual(states(r), { claude: 'registered', codex: 'not-installed' })
  } finally { s.done() }
})

test('finds a new enough node on PATH, never the one inside Harness', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshb-node-'))
  const exe = process.platform === 'win32' ? 'node.exe' : 'node'
  try {
    const harness = path.join(dir, 'DeepSeek Harness.app')
    const mine = path.join(dir, 'bin')
    for (const d of [path.join(harness, 'runtime'), mine]) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, exe), '') }
    const env = { PATH: [path.join(harness, 'runtime'), mine].join(path.delimiter) }
    const opts = { env, platform: process.platform, exclude: [harness] }
    assert.equal(findNode({ ...opts, version: () => 'v24.1.0' }), path.join(mine, exe))
    assert.notEqual(findNode({ ...opts, version: (b) => (b.startsWith(mine) ? 'v20.0.0' : 'v24.1.0') }), path.join(mine, exe), 'an old node on PATH is skipped')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  assert.equal(nodeVersionOk('v22.15.0'), true)
  assert.equal(nodeVersionOk('v22.14.1'), false)
  assert.equal(nodeVersionOk(''), false)
})

test('versions compare numerically, a prerelease before its release', () => {
  assert.ok(compareVersions('0.10.0', '0.9.9') > 0)
  assert.ok(compareVersions('0.5.0-next.0', '0.5.0') < 0)
  assert.equal(compareVersions(VERSION, VERSION), 0)
})

test('the Codex Stop hook plugins 0.6.0-0.6.3 added is taken out with its trust, once', () => {
  const s = sandbox()
  try {
    assert.equal(s.run().codexHook, 'none') // never had one
    // A config as 0.6.3 left it: our table without cwd or tool_timeout_sec, the hook, Codex's trust.
    const script = path.join(s.app, 'src', 'server.mjs')
    const table = editCodexConfig('model = "x"\n', { command: process.execPath, args: [script] }).replace(/^(?:tool_timeout_sec|cwd) = .*\n/gm, '')
    const old = `${table.replace(/\s+$/, '')}\n\n${codexHookBlockFor('/x/.dsh-baton/bin/codex-stop-hook')}\n[hooks.state.${JSON.stringify(`${s.codexFile}:stop:0:0`)}]\ntrusted_hash = "sha256:a"\n`
    fs.writeFileSync(s.codexFile, old)
    // What the old hook kept beside it, read by nothing now.
    const state = path.join(s.home, '.dsh-baton', 'codex-hook')
    fs.mkdirSync(state, { recursive: true })
    for (const f of ['registered.json', 'trust-noted.json', 'alive', 'pending.json']) fs.writeFileSync(path.join(state, f), '{}')
    const r = s.run()
    assert.deepEqual(fs.readdirSync(state), ['pending.json'], 'the old hook still reads pending.json in conversations opened before')
    assert.equal(r.codexHook, 'removed')
    assert.equal(states(r).codex, 'unchanged')
    const text = fs.readFileSync(s.codexFile, 'utf8')
    assert.doesNotMatch(text, /codex-stop-hook|hooks\.|trusted_hash/)
    assert.match(text, /^tool_timeout_sec = 3600$/m)
    assert.ok(text.includes(`[mcp_servers.dsh-baton]\ncwd = '${s.home}'\n`), 'cwd too, in the same write')
    assert.match(text, /^model = "x"$/m)
    // Later starts find nothing to take out and leave the file as it is.
    assert.equal(s.run().codexHook, 'none')
    assert.equal(fs.readFileSync(s.codexFile, 'utf8'), text)
    // The time the value appeared is noted for the server; taken out and put back, noted again.
    const noteFile = path.join(s.home, '.dsh-baton', 'codex-timeout.json')
    const first = JSON.parse(fs.readFileSync(noteFile, 'utf8'))
    assert.equal(first.value, 3600)
    fs.writeFileSync(s.codexFile, text.replace(/^tool_timeout_sec = .*\n/m, ''))
    const wait = Date.now() + 20
    while (Date.now() < wait) { /* a later millisecond */ }
    s.run()
    assert.ok(JSON.parse(fs.readFileSync(noteFile, 'utf8')).since > first.since)
  } finally { s.done() }
  // A config dsh-baton cannot write: the Plugins page shows Codex as failed, with why.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const locked = sandbox()
    try {
      locked.run()
      const table = fs.readFileSync(locked.codexFile, 'utf8').replace(/^tool_timeout_sec = .*\n/m, '')
      fs.writeFileSync(locked.codexFile, `${table}\n${codexHookBlockFor('/x/.dsh-baton/bin/codex-stop-hook')}`)
      fs.chmodSync(path.dirname(locked.codexFile), 0o555)
      const r = locked.run()
      assert.match(r.codexHook, /^failed \(EACCES\)$/)
      assert.equal(states(r).codex, 'failed')
      assert.equal(r.ok, false)
    } finally {
      fs.chmodSync(path.dirname(locked.codexFile), 0o755)
      locked.done()
    }
  }
  // Without Codex there is nothing to look at.
  const none = sandbox({ codex: false })
  try { assert.equal(none.run().codexHook, 'none') } finally { none.done() }
})

test('Codex registration preserves complete TOML values and comments', (t) => {
  if (spawnSync('python3', ['-c', 'import tomllib']).status !== 0) return t.skip('python3 with tomllib unavailable')
  const entry = { ...harnessRuntime('Harness'), args: ['server.mjs'] }
  const parse = (body) => {
    const input = editCodexConfig(body, entry, '/home')
    assert.equal(editCodexConfig(input, entry, '/home'), input)
    const parsed = spawnSync('python3', ['-c', 'import json,sys,tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())))'], { input, encoding: 'utf8' })
    assert.equal(parsed.status, 0, parsed.stderr)
    return JSON.parse(parsed.stdout).mcp_servers['dsh-baton']
  }
  const header = '[mcp_servers.dsh-baton]\ncommand = "old"\n'
  assert.equal(parse(header + 'env = { X = "1" } # ${HOME}').env.X, '1')
  const dotted = parse(header + 'env.PROMPT = """first\nsecond"""\nenabled = false')
  assert.equal(dotted.env.PROMPT, 'first\nsecond')
  assert.equal(dotted.enabled, false)
  const normal = parse(header + 'args = ["old"]\n[mcp_servers.dsh-baton.env]\nPATH = "mine"')
  assert.deepEqual(normal.env, { ELECTRON_RUN_AS_NODE: '1', PATH: 'mine' })
  const multiline = parse(`[mcp_servers.dsh-baton]
command = """old
[mcp_servers.other]
command = 'a'"""
args = [ # ]
  '''old
  ]''', """two
  lines""",
]
env = { "X.Y" = '''first
second''', A = "},]", B = "a,b" } # } ]
settings = { options = [1, 2], inner = { key = "v" } }`)
  assert.equal(multiline.command, 'Harness')
  assert.deepEqual(multiline.args, ['server.mjs'])
  assert.deepEqual(multiline.env, { ELECTRON_RUN_AS_NODE: '1', 'X.Y': 'first\nsecond', A: '},]', B: 'a,b' })
  assert.equal(multiline.settings.inner.key, 'v')
})

test('unreadable Codex tables fail registration without a partial repair', () => {
  const s = sandbox()
  try {
    const text = '[mcp_servers.dsh-baton]\ncommand = "old"\nargs = ["x" # ]\n'
    fs.writeFileSync(s.codexFile, text)
    const result = s.run().clients.find((c) => c.id === 'codex')
    assert.equal(result.state, 'failed')
    assert.match(result.error, /TOML/)
    assert.equal(fs.readFileSync(s.codexFile, 'utf8'), text)
  } finally { s.done() }
})

test('bridge settings survive registration, newer settings win and Claude switches to stdio', () => {
  const entry = { command: 'node', args: ['server.mjs'] }
  const old = { disabled: true, env: { DSH_BRIDGE_BACKEND: 'headless', X: 'old' } }
  const current = { disabled: false, env: { X: 'new' } }
  for (const edit of [editClaudeConfig, editAntigravityConfig]) {
    const migrate = (extra) => {
      const text = JSON.stringify({ mcpServers: { 'dsh-bridge': old, 'dsh-baton': extra } })
      const servers = JSON.parse(edit(text, entry)).mcpServers
      assert.equal(servers['dsh-bridge'], undefined)
      return servers['dsh-baton']
    }
    assert.deepEqual(migrate().env, { DSH_BATON_BACKEND: 'headless', X: 'old' })
    assert.equal(migrate().disabled, true)
    assert.deepEqual(migrate(current).env, { DSH_BATON_BACKEND: 'headless', X: 'new' })
    assert.equal(migrate(current).disabled, false)
  }
  const http = { type: 'http', url: 'https://example.invalid', headers: { X: '1' }, disabled: true, env: { Y: '2' } }
  const claude = editClaudeConfig(JSON.stringify({ mcpServers: { 'dsh-baton': http } }), entry)
  assert.deepEqual(JSON.parse(claude).mcpServers['dsh-baton'], { type: 'stdio', ...entry, disabled: true, env: http.env })
  const before = '[mcp_servers.dsh-bridge]\nenabled = false\n[mcp_servers.dsh-bridge.env]\nDSH_BRIDGE_BACKEND = "headless"\nX = "old"\n'
  const migrated = editCodexConfig(before, entry)
  assert.match(migrated, /^enabled = false$/m)
  assert.doesNotMatch(migrated, /dsh-bridge|DSH_BRIDGE_/)
  assert.deepEqual(readCodexEntry(migrated).env, { DSH_BATON_BACKEND: 'headless', X: 'old' })
  const both = editCodexConfig(before + '[mcp_servers.dsh-baton]\nenabled = true\nenv.X = "new"', entry)
  assert.match(both, /^enabled = true$/m)
  assert.deepEqual(readCodexEntry(both).env, { DSH_BATON_BACKEND: 'headless', X: 'new' })
})

test('Codex config with Windows path keys and \\U escapes is still edited', () => {
  const text = '[projects."C:\\\\Users\\\\x"]\ntrust_level = "trusted"\n\n[k."\\U0001F600"]\ny = 2\n\n[mcp_servers.dsh-baton]\ncommand = "old"\ntool_timeout_sec = 3600\n'
  const out = editCodexConfig(text, { command: 'node', args: ['s.mjs'] }, '/h')
  assert.match(out, /\[projects\."C:\\\\Users\\\\x"\]\ntrust_level = "trusted"/)
  assert.match(out, /\[k\."\\U0001F600"\]/)
  assert.match(out, /command = 'node'/)
  // An escape TOML does not have is still refused.
  assert.throws(() => editCodexConfig('[p."C:\\q"]\n', { command: 'node', args: ['s.mjs'] }, '/h'))
})

test('an update that cannot be put in place leaves the installed server whole and says so', (t) => {
  const s = sandbox(); t.after(s.done)
  assert.equal(s.run().ok, true)
  const pkg = path.join(s.pkg, 'package.json')
  const appPkg = path.join(s.app, 'package.json')
  const versionAt = (f) => JSON.parse(fs.readFileSync(f, 'utf8')).version
  fs.writeFileSync(pkg, JSON.stringify({ ...JSON.parse(fs.readFileSync(pkg, 'utf8')), version: '99.0.0' }))
  const held = () => { throw Object.assign(new Error('EPERM: held by another program'), { code: 'EPERM' }) }
  // Nothing can be copied: the version before still runs and stays registered.
  const copy = t.mock.method(fs, 'copyFileSync', held)
  const r = s.run()
  copy.mock.restore()
  assert.equal(r.ok, true)
  assert.match(r.updateError, /held by another program/)
  assert.equal(versionAt(appPkg), VERSION)
  assert.ok(fs.existsSync(path.join(s.app, 'src', 'server.mjs')))
  // One file held half-way (its folder cannot be moved, it cannot be written): all of it goes back.
  const [mv, cp] = [fs.renameSync, fs.copyFileSync]
  for (const f of [path.join('src', 'server.mjs'), path.join('src', 'waiters.mjs'), path.join('host', 'lib', 'index.js'), 'package.json']) {
    const file = path.join(s.app, f)
    for (const part of ['src', 'host']) for (const name of fs.readdirSync(path.join(s.pkg, part), { recursive: true })) if (/\.m?js$/.test(name)) fs.appendFileSync(path.join(s.pkg, part, name), '// newer\n')
    fs.writeFileSync(path.join(s.pkg, 'src', 'added.mjs'), '')
    const before = appDigest(s.app)
    const moves = t.mock.method(fs, 'renameSync', (from, to) => (file === from || file.startsWith(from + path.sep) || file === to ? held() : mv(from, to)))
    const copies = t.mock.method(fs, 'copyFileSync', (from, to) => (to === file ? held() : cp(from, to)))
    const part = s.run()
    moves.mock.restore()
    copies.mock.restore()
    assert.match(part.updateError, /held by another program/, f)
    assert.equal(appDigest(s.app), before, f)
    assert.deepEqual(fs.readdirSync(path.dirname(s.app)).filter((n) => n.startsWith('app')), ['app'], f)
  }
  // A folder that cannot be moved has its files written over instead.
  const rename = fs.renameSync
  const move = t.mock.method(fs, 'renameSync', (from, to) => (from === path.join(s.app, 'src') ? held() : rename(from, to)))
  fs.appendFileSync(path.join(s.pkg, 'src', 'server.mjs'), '// new\n')
  const again = s.run()
  move.mock.restore()
  assert.equal(again.ok, true)
  assert.equal(again.updateError, null)
  assert.equal(versionAt(appPkg), '99.0.0')
  assert.match(fs.readFileSync(path.join(s.app, 'src', 'server.mjs'), 'utf8'), /\/\/ new\n$/)
  assert.deepEqual(fs.readdirSync(path.dirname(s.app)).filter((n) => n.startsWith('app')), ['app'])
})

test('a first install that fails says why, and works from a folder with non-ASCII letters', (t) => {
  const s = sandbox(); t.after(s.done)
  const copy = t.mock.method(fs, 'copyFileSync', () => { throw Object.assign(new Error('EPERM: held by another program'), { code: 'EPERM' }) })
  const r = s.run()
  copy.mock.restore()
  assert.equal(r.ok, false)
  assert.match(r.error, /held by another program/)
  const pkg = path.join(s.dir, '用户 张三', 'pkg')
  const app = path.join(s.dir, '用户 张三', '.dsh-baton', 'app')
  fs.mkdirSync(path.dirname(pkg), { recursive: true })
  fs.renameSync(s.pkg, pkg)
  const ok = s.run({ root: pkg, app })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.ok(fs.existsSync(path.join(app, 'src', 'server.mjs')))
})

test('the version before is kept, and said, even when its package.json cannot be read', (t) => {
  const s = sandbox(); t.after(s.done)
  assert.equal(s.run().ok, true)
  const pkg = path.join(s.pkg, 'package.json'), held = path.join(s.app, 'package.json')
  fs.writeFileSync(pkg, JSON.stringify({ ...JSON.parse(fs.readFileSync(pkg, 'utf8')), version: '99.0.0' }))
  const before = appDigest(s.app)
  const no = () => { throw Object.assign(new Error('EBUSY: held'), { code: 'EBUSY' }) }
  const [read, mv, cp] = [fs.readFileSync, fs.renameSync, fs.copyFileSync]
  const mocks = [t.mock.method(fs, 'readFileSync', (f, ...a) => (f === held ? no() : read(f, ...a))),
    t.mock.method(fs, 'renameSync', (from, to) => ([from, to].includes(held) ? no() : mv(from, to))), t.mock.method(fs, 'copyFileSync', (from, to) => ([from, to].includes(held) ? no() : cp(from, to)))]
  const r = s.run()
  for (const m of mocks) m.mock.restore()
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.match(r.updateError, /EBUSY/)
  assert.equal(appDigest(s.app), before)
  // An emptied folder left by an earlier update goes with the next one; one with files stays.
  const [empty, full] = ['1', '2'].map((n) => `${s.app}.old-${n}`)
  fs.mkdirSync(empty); fs.mkdirSync(full); fs.writeFileSync(path.join(full, 'x'), '')
  assert.equal(s.run().updateError, null)
  assert.deepEqual([fs.existsSync(empty), fs.existsSync(full)], [false, true])
})
