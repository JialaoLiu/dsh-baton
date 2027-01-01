// Which conversation hands a task over: its id and the name its own app shows, so the message in
// Harness can say where it came from and lead back there. Read from what each client keeps on this
// computer, no model asked; whatever cannot be read is left out, and a send never fails on it.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { antigravityConversationTitle } from './folder.mjs'

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return null } }

// Claude Code keeps one file per running process, named by its pid: the session in it now, the
// name of the conversation and, in the desktop app, the app's own id for it. A command in the
// conversation (the CLI) is known by the session id Claude Code gives it instead.
function claudeOrigin(env) {
  const dir = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions')
  const pid = Number(env.DSH_BATON_CLIENT_PID)
  let s = pid > 1 ? readJson(path.join(dir, `${pid}.json`)) : null
  const id = env.CLAUDE_CODE_SESSION_ID
  if (!s && id) {
    let names = []
    try { names = fs.readdirSync(dir).filter((n) => /^\d+\.json$/.test(n)) } catch { /* an older Claude Code */ }
    for (const n of names) { const x = readJson(path.join(dir, n)); if (x?.sessionId === id) { s = x; break } }
  }
  if (!s) return id ? { id } : null
  return { id: s.hostSessionId ?? s.sessionId, name: s.name }
}

// The names of the ChatGPT app's list, a line for each time one is given: the last counts.
function codexName(id, env) {
  try {
    const lines = fs.readFileSync(path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'session_index.jsonl'), 'utf8').split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes(id)) continue
      try { const r = JSON.parse(lines[i]); if (r.id === id) return r.thread_name } catch { /* cut off */ }
    }
  } catch { /* none yet */ }
  return undefined
}

const AG = 'antigravity.google/conversation_id'
export function origin(client, { meta, env = process.env } = {}) {
  try {
    let o = null
    if (client === 'claude') o = claudeOrigin(env)
    else if (client === 'codex') {
      const id = meta?.['x-codex-turn-metadata']?.thread_id ?? meta?.threadId ?? env.CODEX_THREAD_ID
      if (id) o = { id, name: codexName(id, env) }
    } else if (client === 'antigravity' && meta?.[AG]) o = { id: meta[AG], name: antigravityConversationTitle(meta) }
    if (!o || !/^[\w-]{1,80}$/.test(o.id ?? '')) return undefined
    const name = typeof o.name === 'string' ? o.name.replace(/\s+/g, ' ').trim() : ''
    return { id: o.id, ...(name ? { name: [...name].slice(0, 60).join('') } : {}) }
  } catch { return undefined }
}
