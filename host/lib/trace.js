// Evidence belongs to a delivered prompt, not to the most recent session tail.
import { createHash } from 'node:crypto'

const text = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter(b => b?.type === 'text').map(b => b.text).join('\n') : ''
const prompt = e => e.type === 'user/message' && ['goal', 'user'].includes(e.data?.source?.kind)
const tool = e => ['tool/call', 'tool/result', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch'].includes(e.type)
// Harness's shell tool is bash, on Windows pwsh. A command that fails is no tool error there:
// only this last line of its output says so.
const SHELLS = new Set(['bash', 'pwsh'])
const ENDED = /\[(?:exit code:\s*(-?\d+|null)|killed by signal:\s*[^\]]+)\]\s*$/
const key = (turn, id) => JSON.stringify([turn, id])

// The live counter keeps identifiers and outcomes only. A detail query also keeps
// event references for the duration of that request. Never persist raw tool data.
function record(calls, e, turn, detail, anchored = true) {
  const d = e.data
  const inner = e.type.startsWith('tool/ptc-')
  const done = e.type === 'tool/result' || e.type === 'tool/ptc-dispatch'
  const m = inner ? d : d.message ?? d
  const id = inner ? d.subCallId : d.callId ?? m.toolCallId
  if (!id) return
  const k = key(turn, id)
  let row = calls.get(k)
  // A steer can arrive halfway through a tool. Its earlier arguments and
  // later result belong to the preceding prompt, not to the new request.
  if (anchored && !row && (inner ? !calls.has(key(turn, d.rootCallId ?? d.parentCallId)) : done)) {
    calls.partial = true
    return
  }
  if (!row) {
    row = { id, turn, inner, parent: inner ? d.parentCallId ?? d.rootCallId : null, name: d.name, seq: e.seq }
    calls.set(k, row)
  }
  if (detail && (!done || inner)) row.call ??= e
  if (!done) return
  row.done = true
  if (detail) row.result = e
  const ended = SHELLS.has(row.name) ? ENDED.exec(text(m.content)) : null
  row.exit = ended?.[1] && ended[1] !== 'null' ? ended[1] : undefined
  row.bad = !!(m.isError || d.error || (ended && ended[1] !== '0'))
}

function counts(calls) {
  const parents = new Set()
  let steps = 0, missing = 0, unsuccessful = 0
  for (const row of calls.values()) if (row.parent && calls.has(key(row.turn, row.parent))) calls.get(key(row.turn, row.parent)).wraps = true
  for (const row of calls.values()) {
    // A run_code call around other tools is not a step of its own.
    if (!row.wraps) steps++
    if (!row.done || !row.name) missing++
    if (!row.bad) continue
    let id = row.parent
    while (id) {
      const k = key(row.turn, id)
      if (parents.has(k)) break
      parents.add(k)
      id = calls.get(k)?.parent
    }
  }
  for (const [k, row] of calls) {
    row.counted = row.bad && !parents.has(k)
    if (row.counted) unsuccessful++
  }
  return { steps, unsuccessful, missing, ...(calls.partial ? { partial: true } : {}) }
}

const buckets = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
export async function sample(controller, sessionId) {
  if (typeof controller.projections !== 'function') return null
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 75)
  try {
    const p = await Promise.race([
      controller.projections({ sessionId }, abort.signal),
      new Promise(resolve => abort.signal.addEventListener('abort', () => resolve(null), { once: true })),
    ])
    const values = buckets.map(k => p?.values?.tokenUsage?.[k])
    return p?.kind === 'sequenced' && Number.isSafeInteger(p.asOfSeq) && values.every(n => Number.isSafeInteger(n) && n >= 0)
      ? { seq: p.asOfSeq, values } : null
  } catch { return null } finally { clearTimeout(timer) }
}

function delta(start, end, last) {
  if (!start || !end || end.seq <= start.seq || end.seq < last) return null
  const diff = end.values.map((v, i) => v - start.values[i])
  if (diff.some(n => n < 0) || !diff.some(Boolean)) return null
  return { input: diff[0], output: diff[1], cache: diff[2] + diff[3] }
}

export function liveTrace(controller, persist) {
  const tracking = new WeakMap()
  function observe(run, e, turn) {
    if (!run.trace || run.trace.closed) return
    const t = run.trace
    if (!t.started && e.type === 'assistant/message') t.shared = true
    if (prompt(e) && e.data.source.rpcId !== run.requestId) t.shared = true
    if (!t.started) {
      if (e.type !== 'user/message' || e.data.source?.rpcId !== run.requestId) return
      t.started = true
      t.turn = turn
      tracking.set(run, new Map())
      // Read here, not before the send: the session is loaded by now, and what an earlier
      // turn used while this message was queued is not counted.
      t.sampling = sample(controller, run.sessionId).then(start => { t.start = start; delete t.sampling })
    }
    if (t.first == null && (e.type === 'assistant/message' || e.type === 'assistant/attempt')) t.first = e.seq
    const calls = tracking.get(run)
    if (calls && tool(e)) record(calls, e, t.turn ?? e.data.turn, false)
    if (e.type === 'turn/start' && t.turn == null) t.turn = turn
    if (e.type !== 'turn/end') return
    t.closed = true
    tracking.delete(run)
    if (calls) t.counts = counts(calls)
    if (calls) Promise.all([sample(controller, run.sessionId), t.sampling]).then(([end]) => {
      // A start read after the first reply would leave that reply out.
      if (t.first != null && t.start?.seq >= t.first) t.start = null
      t.tokens = delta(t.start, end, e.seq)
      if (t.tokens) t.cache = { read: end.values[2] - t.start.values[2], write: end.values[3] - t.start.values[3] }
      if (end && end.seq > e.seq) t.shared = true
      persist(run)
    }).catch(() => {})
  }
  return observe
}

export function receipt(run) {
  const t = run.trace
  if (!t?.started || !t.closed) return undefined
  return {
    ...Object.fromEntries(Object.entries(t.counts ?? {}).filter(([, n]) => n)),
    ...(!t.counts ? { partial: true } : {}),
    tokens: t.tokens ?? null,
    ...(t.shared ? { shared: true } : {}),
  }
}

// The receipt as the one line the user gets to see, ready to copy: a caller asked to put
// numbers into words left them out (two of two runs, 2026-12-30).
export function receiptLine(r) {
  if (!r) return ''
  const n = v => v < 1000 ? String(v) : v < 1e6 ? (v / 1000).toFixed(v < 1e4 ? 1 : 0) + 'k' : (v / 1e6).toFixed(1) + 'M'
  const s = v => v === 1 ? '' : 's'
  const about = r.approximate ? '~' : ''
  return [
    r.steps && `${r.steps} step${s(r.steps)}`,
    r.unsuccessful && `${r.unsuccessful} unsuccessful`,
    r.files && `${about}${r.files} file${s(r.files)} changed`,
    r.checks && `checks ${r.checks}`,
    r.tokens && `DSH tokens: ${n(r.tokens.input)} new input, ${n(r.tokens.output)} output, ${n(r.tokens.cache)} cached`,
    r.first_round_only ? 'first round only' : r.shared && 'includes other work in the session',
  ].filter(Boolean).join(' · ')
}

// Redact complete fields before excerpting or splitting them into pages.
function clean(value) {
  return String(value)
    .replace(/((?:cookie|set-cookie)\s*["']?\s*[:=]\s*["']?)[^"'\r\n]+/gi, '$1[redacted]')
    .replace(/((?:authorization|proxy-authorization)\s*["']?\s*[:=]\s*["']?)(?:bearer\s+|basic\s+)?[^"'\r\n,}]+/gi, '$1[redacted]')
    .replace(/((?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|signature|cookie)\s*["']?\s*[:=]\s*["']?)[^\s"'&,}]+/gi, '$1[redacted]')
    .replace(/(https?:\/\/[^\/\s:@]+:)[^@\s/]+@/gi, '$1[redacted]@')
    .replace(/\b(?:sk-[\w-]{10,}|gh[pousr]_[\w-]{10,}|github_pat_[\w-]+|Bearer\s+[\w.+/=-]+)/gi, '[redacted]')
}

function scope(events, run, turn) {
  if (!run && turn == null) return { events, shared: false }
  let start = -1, anchor = -1
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    if (e.type === 'turn/start') {
      start = i
      if (!run && e.data.turn === turn) { anchor = i; break }
    }
    if (run?.requestId && e.type === 'user/message' && e.data.source?.rpcId === run.requestId) { anchor = i; break }
  }
  if (anchor < 0) return null
  if (run && events[anchor + 1]?.type === 'turn/start') start = anchor + 1
  let end = Math.max(anchor, start) + 1
  while (end < events.length && events[end].type !== 'turn/start') {
    if (events[end++].type === 'turn/end') break
  }
  const shared = run && (run.trace?.shared || events.slice(Math.max(0, start), end).filter(prompt).length > 1)
  return { events: events.slice(anchor, end), turn: events[start]?.data?.turn ?? turn, shared: !!shared }
}

function indexCalls(events, turn, anchored) {
  const calls = new Map()
  for (const e of events) {
    if (e.type === 'turn/start') turn = e.data.turn
    if (tool(e)) record(calls, e, e.data.turn ?? turn, true, anchored)
  }
  return calls
}

// One row per page or file, however often it shows up, the strongest evidence first.
const RANK = {
  sources: ['retrieved', 'fetch_error', 'citation', 'search', 'mentioned'],
  files: ['created', 'modified', 'deleted', 'diff', 'artifact', 'image', 'file', 'attachment', 'screenshot', 'referenced', 'attempted', 'mentioned'],
}
const rank = (view, kind) => { const i = RANK[view].indexOf(kind); return i < 0 ? RANK[view].length - 2 : i }

function references(events, calls, view, ev) {
  const found = new Map()
  const add = (name, step, value) => {
    const row = found.get(name)
    if (!row) return found.set(name, { ...value, ...(step ? { steps: [step] } : {}) })
    if (step && !row.steps?.includes(step)) (row.steps ??= []).push(step)
    const better = rank(view, value.kind) < rank(view, row.kind)
    for (const [k, v] of Object.entries(value)) if (v != null && (row[k] == null || (better && k !== 'path'))) row[k] = v
  }
  const used = new Map([...calls.values()].filter(r => r.result).map(r => [r.result, r]))
  for (const e of events) {
    const row = used.get(e)
    if (row?.wraps || (!row && e.type !== 'assistant/message')) continue
    const d = e.data, m = d.message ?? d, meta = d.meta ?? m.meta ?? {}
    const from = row ? 'E' + row.seq : undefined, args = argsOf(row)
    const said = row ? {} : { in_answer: true }
    if (view === 'sources') {
      const source = (url, kind, more = {}) => {
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return
        // Search results number their hits in the fragment (…#1).
        const page = url.replace(/#\d*$/, '')
        add(page, from, { kind, url: page, ...said, ...more })
      }
      if (Array.isArray(meta.sources)) for (const x of meta.sources) source(x?.url, 'search', { title: x?.title, citation: x?.id, snippet: x?.snippet })
      if (row && (meta.url || row.name === 'web_fetch')) {
        const status = Number(meta.statusCode)
        source(meta.url ?? args?.url, row.bad || status >= 400 ? 'fetch_error' : row.name === 'web_fetch' && status >= 200 && status < 300 ? 'retrieved' : 'mentioned')
      }
      for (const part of [m, meta, ...(Array.isArray(m.content) ? m.content : [])]) {
        if (Array.isArray(part?.citations)) for (const c of part.citations) source(c?.url, 'citation', { title: c?.title, citation: c?.id, snippet: c?.snippet })
      }
      // Links inside a page or a search hit are not sources of the run: only what a command
      // printed or the reply says.
      if (!['web_search', 'web_fetch'].includes(row?.name)) for (const url of text(m.content).match(/https?:\/\/[^\s<>"'\])]+/g) ?? []) source(url.replace(/[.,;:*`]+$/, ''), 'mentioned')
    } else {
      const file = (kind, path, extra = {}) => add(path ?? extra.handle, from, { kind, path, ...said, ...extra })
      const path = meta.path ?? meta.filePath ?? meta.file_path ?? args?.output_path ??
        (['write', 'screenshot', 'generate_image'].includes(row?.name) ? args?.file_path ?? args?.path : undefined)
      if (typeof path === 'string') file(row?.bad ? 'attempted' : meta.operation ?? 'referenced', path)
      // A path in stdout is a lead, never proof that a file exists.
      for (const match of text(m.content).matchAll(/(?:^|[\s("'\x60])((?:\/|\.\.?\/|[a-z]:[\\/])[^\s"'\x60<>]+?\.(?:png|jpe?g|gif|webp|avif))(?=$|[\s)"'\x60,])/gi)) {
        if (match[1] !== path) file('mentioned', match[1])
      }
      if (Array.isArray(meta.artifacts)) for (const x of meta.artifacts) {
        if (x?.path || x?.id) file(x.type ?? 'artifact', x.path, { handle: x.id, mime: x.mimeType })
      }
      if (Array.isArray(meta.diffs)) for (const diff of meta.diffs) if (diff?.path) file('diff', diff.path, { oldText: diff.oldText, newText: diff.newText })
      if (Array.isArray(m.content)) for (const [i, x] of m.content.entries()) {
        if (!['image', 'file', 'attachment', 'screenshot'].includes(x?.type)) continue
        file(x.type, x.path ?? x.source?.path ?? path ?? args?.path ?? args?.file_path, { handle: x.id ?? x.fileId ?? ('event:' + e.seq + ':' + i), mime: x.mimeType, bytes_omitted: true })
      }
    }
  }
  // What Baton saw change in the folder, with paths relative to it.
  if (view === 'files') for (const group of [ev, ...(ev?.worktrees ?? [])]) {
    for (const kind of ['created', 'modified', 'deleted']) {
      for (const entry of group?.changes?.[kind] ?? []) {
        const { path, ...lines } = typeof entry === 'string' ? { path: entry } : entry
        const known = group.path ? undefined : [...found.keys()].find(p => String(p).replaceAll('\\', '/').endsWith('/' + path))
        add(known ?? (group.path ? group.path + '/' + path : path), undefined, { kind, path: known ?? path, worktree: group.path, ...lines })
      }
    }
  }
  return [...found.values()].sort((x, y) => rank(view, x.kind) - rank(view, y.kind))
    // An image without a path is named by where it is in the log.
    .map(({ handle, ...row }, i) => ({ id: (view === 'files' ? 'F' : 'S') + (i + 1), ...row, ...(handle && !(row.path && String(handle).startsWith('event:')) ? { handle } : {}) }))
}

const stringify = value => typeof value === 'string' ? value : JSON.stringify(value)
const short = (s, n = 96) => s.length > n ? s.slice(0, n) + '…' : s

function argsOf(row) {
  const a = row?.call?.data.arguments
  if (typeof a !== 'string') return a
  try { return JSON.parse(a) } catch { return undefined }
}

// What a step did, in one line: its command, path, page or query rather than whatever comes first.
const MAIN = ['command', 'cmd', 'url', 'queries', 'query', 'path', 'file_path', 'pattern', 'code', 'patch', 'input']
function gist(row) {
  const args = argsOf(row), main = MAIN.map(k => args?.[k]).find(v => v?.length)
  return stringify(Array.isArray(main) ? main.join(' | ') : main ?? row.call?.data.arguments ?? '')
}

function step(row, calls, full) {
  const { call, result } = row
  const raw = gist(row), safe = clean(raw).replace(/\s+/g, ' ')
  const start = call?.type === 'tool/ptc-dispatch' ? undefined : call?.time
  const around = row.parent && calls.get(key(row.turn, row.parent))
  return {
    id: 'E' + row.seq, tool: row.name,
    time: start == null ? undefined : new Date(start).toISOString(), ms: start != null && result?.time >= start ? result.time - start : undefined,
    state: !row.done ? 'missing_result' : row.bad ? 'unsuccessful' : 'ok',
    exit: row.exit === undefined ? undefined : Number(row.exit),
    ...(row.later_ok ? { later_ok: row.later_ok } : {}),
    ...(row.bad && !row.counted ? { counted_in_child: true } : {}),
    ...(result?.data.meta?.truncated || result?.data.message?.meta?.truncated ? { truncated_at_source: true } : {}),
    ...(full ? { turn: row.turn, step: call?.data.step ?? result?.data.step, call_id: row.id, inside: around ? 'E' + around.seq : undefined }
      : { what: short(safe), omitted: safe.length > 96 || undefined, redacted: clean(raw) !== raw || undefined }),
  }
}

function details(row, part) {
  const d = row.result?.data
  const m = d?.message ?? d
  if (part === 'args') return row.call?.data.arguments
  if (part === 'error') return d?.error
  if (part !== 'result') throw new Error('Use part: result, args or error.')
  if (!m?.content) return undefined
  if (Array.isArray(m.content) && !m.content.some(p => p?.type === 'text')) return undefined
  return text(m.content)
}

export function evidenceCounts(ev) {
  if (!ev) return {}
  let files = 0
  for (const group of [ev, ...(ev.worktrees ?? [])]) {
    for (const kind of ['created', 'modified', 'deleted']) files += group.changes?.[kind]?.length ?? 0
  }
  return {
    ...(files ? { files } : {}),
    ...(ev.changes?.truncated || ev.same_folder_runs?.length || ev.worktrees?.some(w => w.incomplete) ? { approximate: true } : {}),
    ...(ev.checks?.length ? { checks: ev.checks.filter(c => c.passed).length + '/' + ev.checks.length } : {}),
  }
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)
const views = ['summary', 'errors', 'steps', 'sources', 'files', 'item']

// The cursor fixes the last visible event. All offsets are into the already
// redacted representation. Byte pages never split a UTF-8 character.
export function trace(log, run, request, ev) {
  const { view = 'summary', turn, cursor, limit = 5, id, part = 'result', bytes = 1024, session_id } = request
  if (!views.includes(view)) throw new Error('Use view: ' + views.join(', '))
  if (!Number.isInteger(limit) || limit < 1 || limit > 20 || !Number.isInteger(bytes) || bytes < 64 || bytes > 8192) throw new Error('Use limit 1–20 and bytes 64–8192.')
  if (turn != null && (run || !Number.isSafeInteger(turn) || turn < 0)) throw new Error('Use turn with session_id only.')
  if (view === 'item' && (typeof id !== 'string' || !/^[ESFC]\d+$/.test(id))) throw new Error('Use id from a steps, sources, files or checks row.')
  let all = log?.events
  if (!Array.isArray(all) || !all.length) return { unavailable: 'No session events.' }
  if (all.some(e => !Number.isSafeInteger(e.seq))) all = all.map((e, seq) => ({ ...e, seq }))
  const [last, offset, signature] = cursor == null ? [all.at(-1).seq, 0] : String(cursor).split('.').map((v, i) => i < 2 ? Number(v) : v)
  const end = all.findIndex(e => e.seq === last)
  if (end < 0 || !Number.isSafeInteger(last) || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid or expired trace cursor.')
  const range = scope(all.slice(0, end + 1), run, turn)
  if (!range) return { unavailable: 'Prompt or turn not found in the recorded history.' }
  const { events, shared } = range
  const calls = indexCalls(events, range.turn, !!run)
  const totals = counts(calls)
  const base = { ...(run ? { run_id: run.id } : { session_id }), as_of_seq: last, ...(shared ? { shared: true } : {}) }
  const sig = digest([base, turn, view, id, part, events[0]?.seq, view === 'files' || id?.startsWith('F') || id?.startsWith('C') ? ev : null])
  const at = n => [last, n, sig].join('.')
  if (cursor != null && (signature !== sig || cursor !== at(offset))) throw new Error('Invalid or expired trace cursor.')
  if (view === 'summary') {
    return { ...base, state: run?.state, ...totals, ...evidenceCounts(ev), tokens: run?.trace?.tokens ?? null,
      ...(run?.trace?.cache ? { cache_detail: run.trace.cache } : {}),
      ...(run && !ev ? { evidence: 'unavailable' } : {}),
      ...(ev?.checks?.length ? { check_ids: ev.checks.map((_, i) => 'C' + (i + 1)) } : {}) }
  }

  const kind = view === 'item' ? ({ S: 'sources', F: 'files' })[id[0]] : view
  let rows
  if (kind === 'files' || kind === 'sources') {
    rows = references(events, calls, kind, ev)
  } else if (kind) {
    rows = [...calls.values()].filter(row => !row.wraps || row.counted)
    if (view === 'errors') {
      // Exact repeats only. A later success does not prove the original issue was fixed.
      const successes = new Map()
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i], args = row.call?.data.arguments
        if (!row.done || !args || !Object.keys(args).length) continue
        const k = digest([row.turn, row.name, args])
        if (!row.bad) successes.set(k, 'E' + row.seq)
        else row.later_ok = successes.get(k)
      }
      rows = rows.filter(row => row.counted)
    }
  }

  if (view === 'item') {
    const call = id[0] === 'E' && [...calls.values()].find(r => 'E' + r.seq === id)
    const value = call ? details(call, part) : id[0] === 'C' ? ev?.checks?.[Number(id.slice(1)) - 1] : rows?.find(r => r.id === id)
    if (value == null) return { ...base, id, unavailable: 'No recorded content for this item or part.' }
    const raw = stringify(value), safe = clean(raw), buf = Buffer.from(safe)
    if (offset > buf.length || (buf[offset] & 192) === 128) throw new Error('Invalid byte offset.')
    let next = Math.min(buf.length, offset + bytes)
    while ((buf[next] & 192) === 128) next--
    const info = call ? step(call, calls, true) : {}
    return { ...base, ...info, id, part: call ? part : undefined,
      text: buf.toString('utf8', offset, next), redacted: safe !== raw,
      truncated: next < buf.length, ...(next < buf.length ? { next_cursor: at(next) } : {}) }
  }
  const items = rows.slice(offset, offset + limit).map(entry => {
    const row = kind === 'steps' || kind === 'errors' ? step(entry, calls) : entry
    const item = {}
    for (const [k, value] of Object.entries(row)) {
      if (value == null) continue
      if (['oldText', 'newText', 'snippet'].includes(k)) { item.omitted = true; continue }
      if (k === 'steps' || (typeof value !== 'string' && typeof value !== 'object')) { item[k] = value; continue }
      const raw = stringify(value), safe = clean(raw)
      if (safe !== raw) item.redacted = true
      if (safe.length > 200) item.omitted = true
      item[k] = short(safe, 200)
    }
    return item
  })
  const next = offset + items.length
  return { ...base, items, truncated: next < rows.length, ...(next < rows.length ? { next_cursor: at(next) } : {}) }
}
