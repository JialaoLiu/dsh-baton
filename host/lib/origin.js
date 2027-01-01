// The conversation a relayed message came from. It travels in the message's own request id, behind
// the sender and the uuid ("dsh-baton.<sender>.<uuid>.<base64url of [id, name]>"): Harness keeps
// that id with the message, so the label and its link last as long as the message does.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'

const ID = /^[\w-]{1,80}$/
export function originSuffix(origin) {
  if (!origin || typeof origin !== 'object' || typeof origin.id !== 'string' || !ID.test(origin.id)) return ''
  const name = typeof origin.name === 'string' ? [...origin.name.replace(/\s+/g, ' ').trim()].slice(0, 60).join('') : ''
  return `.${Buffer.from(JSON.stringify(name ? [origin.id, name] : [origin.id])).toString('base64url')}`
}

// What a click opens: built here from the sender and a plain id, never a link the page sends.
export function targetOf(requestId) {
  const m = /^dsh-baton\.(claude|codex|antigravity)\.[0-9a-f-]{36}\.([\w-]{1,800})$/.exec(String(requestId ?? ''))
  let id = null
  try { id = JSON.parse(Buffer.from(m[2], 'base64url').toString('utf8'))[0] } catch { /* said below */ }
  if (typeof id !== 'string' || !ID.test(id)) throw new Error('this message does not say which conversation it came from')
  if (m[1] === 'codex') return { url: `codex://threads/${id}` }
  // Its links open the app, a prompt or a plugin, never one conversation (2.43).
  if (m[1] === 'antigravity') return { app: 'Antigravity' }
  if (!id.startsWith('local_')) throw new Error('this conversation is not in the Claude desktop app')
  return { url: `claude://code/continue?session=${id}` }
}

// An app started from here must not take Harness's own settings for its own (Node mode, say).
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ELECTRON|NODE_|DSH_|CLAUDE|CODEX)/i.test(k)))
const run = (file, args) => new Promise((ok, no) => execFile(file, args, { env: cleanEnv(), timeout: 15_000, windowsHide: true }, (e, out, err) => (e ? no(new Error((err || e.message).trim().split('\n')[0])) : ok())))

export async function openOrigin(requestId, { platform = process.platform, start = run } = {}) {
  const { url, app } = targetOf(requestId)
  if (platform === 'darwin') await start('open', app ? ['-a', app] : [url])
  else if (platform === 'win32') {
    if (app) {
      const exe = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'antigravity', 'Antigravity.exe')
      if (!fs.existsSync(exe)) throw new Error(`${app} was not found`)
      spawn(exe, [], { detached: true, stdio: 'ignore', env: cleanEnv() }).on('error', () => {}).unref()
    } else await start('rundll32.exe', ['url.dll,FileProtocolHandler', url])
  } else throw new Error('opening a conversation works on macOS and Windows')
  return { opened: app ?? url }
}
