#!/usr/bin/env node
// Does the installed DeepSeek Harness still have every service, method and event the plugin
// uses? Run it whenever Harness updates, before users report what broke:
//   node scripts/harness-check.mjs [path to app.asar]
// It reads the app's own bundled code; nothing is started and nothing is sent. Names only: a
// method that keeps its name and changes its answer is for tests/live.mjs to catch.
import fs from 'node:fs'
import path from 'node:path'

const file = process.argv[2] ?? (process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'resources', 'app.asar')
  : '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar')
const code = fs.readFileSync(file).toString('latin1')

// Service -> methods the plugin calls. An array of services: the name before and after a Harness rename.
const SERVICES = [
  [['sessionController'], ['create', 'prompt', 'cancel', 'rename', 'list', 'events', 'projections', 'updateQueue', 'selectModel', 'resolveAgent']],
  [['modelController'], ['catalog']],
  [['agentDefaultModel'], ['currentSelection', 'saveSelection']],
  [['deepseekAccount', 'accountController'], ['getBalance']],
  [['workspaceRegistry'], ['list', 'get', 'create', 'resolveByPath']],
  [['goals'], ['get', 'create', 'edit']],
  [['agents'], ['get']],
  [['actionCards'], ['view', 'act']],
  [['agentTeams'], ['setEnabled']],
]
const EVENTS = ['session/event', 'agent/status', 'agent/error', 'agent/inbox/claimed', 'agent/inbox/discarded', 'agent/inbox/spliced',
  'approval/request', 'approval/asked', 'approval/decided', 'user-questions/request', 'workspace/session-activity', 'goal/activation-changed', 'goal/change',
  'turn/start', 'turn/end', 'user/message', 'assistant/message', 'tool/result', 'session/title']
// Registry members its catalogue leaves out.
const MEMBERS = ['stopSessionActivity', 'archivedSessionIds', 'archiveSession']
const SLOTS = ['conversation.chat.node', 'conversation.chat.user.before', 'plugins.bundle.activation', 'plugins.bundle.config']

// Harness ships a catalogue of its services (key, then each method's signature).
function serviceCode(name) {
  const at = code.search(new RegExp(`key: ["']${name}["'],\\s*summary:`))
  if (at < 0) return null
  const rest = code.slice(at + 10)
  const end = rest.search(/key: ["'][\w.]+["'],\s*summary:/)
  return rest.slice(0, end < 0 ? 100_000 : end)
}
const missing = []
for (const [names, methods] of SERVICES) {
  const name = names.find((n) => serviceCode(n))
  if (!name) { missing.push(`service ${names.join(' / ')}`); continue }
  const body = serviceCode(name)
  for (const m of methods) if (!new RegExp(`\\b${m}\\b\\s*[(<:]`).test(body)) missing.push(`${name}.${m}`)
}
for (const name of [...EVENTS, ...MEMBERS, ...SLOTS]) if (!code.includes(name)) missing.push(name)

const total = SERVICES.reduce((n, [, m]) => n + m.length + 1, 0) + EVENTS.length + MEMBERS.length + SLOTS.length
console.log(missing.length ? `${missing.length} of ${total} names the plugin uses are gone from this Harness:\n  ${missing.join('\n  ')}` : `All ${total} names the plugin uses are in this Harness.`)
process.exitCode = missing.length ? 1 : 0
