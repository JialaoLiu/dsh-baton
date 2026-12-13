// Codex edits need complete assignments, including the original spelling of
// every value. Reject unsupported syntax instead of guessing where it ends.
const number = /^[+-]?(?:inf|nan|(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?)$/
const integer = /^0(?:x[\da-fA-F](?:_?[\da-fA-F])*|o[0-7](?:_?[0-7])*|b[01](?:_?[01])*)$/

export function tomlStatements(input) {
  const text = input.replace(/\r\n/g, '\n')
  let i = 0
  function fail() {
    throw new Error(`Cannot safely edit Codex TOML near line ${text.slice(0, i).split('\n').length}`)
  }
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text) || !text.isWellFormed()) fail()
  function take(re) {
    re.lastIndex = i
    const match = re.exec(text)
    if (!match) return ''
    i = re.lastIndex
    return match[0]
  }
  const space = () => take(/[ \t]*/y)
  const trivia = () => take(/(?:[ \t\n]+|#[^\n]*)*/y)
  function expect(c) {
    if (text[i] !== c) fail()
    i++
  }

  function string(key = false) {
    const start = i
    const q = text[i]
    const multi = !key && text.startsWith(q.repeat(3), i)
    i += multi ? 3 : 1
    while (i < text.length) {
      if (text[i] === q) {
        if (!multi) return text.slice(start, ++i)
        const end = take(q === '"' ? /"+/y : /'+/y)
        if (end.length > 5) fail()
        if (end.length >= 3) return text.slice(start, i)
      } else if (text[i] === '\\' && q === '"') {
        i++
        if (multi && take(/[ \t]*\n[ \t\n]*/y)) continue
        if (take(/["\\btnfr]/y)) continue
        const code = take(/(?:u[\da-fA-F]{4}|U[\da-fA-F]{8})/y)
        const n = parseInt(code.slice(1), 16)
        if (!code || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) fail()
      } else {
        if (!multi && text[i] === '\n') fail()
        i++
      }
    }
    fail()
  }

  // A quoted key's text. Decoded here, not with JSON.parse: TOML has \\UXXXXXXXX (and an
  // escaped backslash before a U, as in "C:\\Users", is no escape at all).
  function basicString(quoted) {
    const simple = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' }
    return quoted.slice(1, -1).replace(/\\(?:([btnfre"\\])|x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|(.))/g, (_, c, x, u, U, bad) => {
      if (bad !== undefined) fail()
      return c ? simple[c] : String.fromCodePoint(parseInt(x ?? u ?? U, 16))
    })
  }

  function keys() {
    const path = []
    for (;;) {
      space()
      if (text[i] === "'") path.push(string(true).slice(1, -1))
      else if (text[i] === '"') {
        path.push(basicString(string(true)))
      } else path.push(take(/[\w-]+/y) || fail())
      space()
      if (text[i] !== '.') return path
      i++
    }
  }

  // A value (including an inline table) seals its path. A parent implied
  // by [a.b] may still get an explicit [a], unlike one defined by a.b = 1.
  function define(parent, path, kind) {
    for (const [index, key] of path.entries()) {
      const last = index === path.length - 1
      let node = parent.get(key)
      if (last) {
        if (kind === 'array' && node?.kind === 'array') node = null
        if (node && !(kind === 'table' && node.kind === 'implicit')) fail()
      } else if (node?.kind === 'value' || (kind === 'value' && ['table', 'array'].includes(node?.kind))) fail()
      node ??= { children: new Map(), kind: 'implicit' }
      if (last) node.kind = kind
      else if (kind === 'value') node.kind = 'dotted'
      parent.set(key, node)
      parent = node.children
    }
    return parent
  }

  function assignment(parent) {
    const start = i
    const key = keys()
    define(parent, key, 'value')
    expect('=')
    space()
    const at = i
    const inline = value()
    return { key, inline, value: text.slice(at, i), raw: text.slice(start, i) }
  }

  function value() {
    if (text[i] === '"' || text[i] === "'") {
      string()
    } else if (text[i] === '[') {
      i++
      trivia()
      while (text[i] !== ']') {
        value()
        trivia()
        if (text[i] === ']') break
        expect(',')
        trivia()
      }
      i++
    } else if (text[i] === '{') {
      i++
      space()
      const entries = []
      const parent = new Map()
      while (text[i] !== '}') {
        if (entries.length) {
          expect(',')
          space()
        }
        entries.push(assignment(parent))
        space()
      }
      i++
      return entries
    } else {
      const token = take(/[^ \t\n,#\]}]+/y)
      if (!['true', 'false'].includes(token) && !number.test(token) && !integer.test(token)) fail()
    }
  }

  const root = new Map()
  let parent = root
  const out = []
  while (i < text.length) {
    const start = i
    space()
    let row = {}
    if (text[i] === '[') {
      const array = take(/\[\[?/y) === '[['
      const table = keys()
      expect(']')
      if (array) expect(']')
      parent = define(root, table, array ? 'array' : 'table')
      row = { table, array }
    } else if (i < text.length && text[i] !== '#' && text[i] !== '\n') {
      row = assignment(parent)
    }
    space()
    row.comment = take(/#[^\n]*/y)
    row.raw = text.slice(start, i)
    out.push(row)
    if (i < text.length) expect('\n')
  }
  if (text.endsWith('\n')) out.push({ raw: '' })
  return out
}
