'use strict'
// The Teach Me web page: serves it on 127.0.0.1, hands the learner's clicks to the plugin and its screens to the page.
// Started by the plugin with `node web/server.js`; it ends with the Claude Code session that started it.
const http = require('http')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')

const PORT = Number(process.env.TEACHME_PORT) || 4747
const DIR = process.env.TEACHME_HOME || path.join(os.homedir(), '.teachme')
const FILE = path.join(DIR, 'web.json')
const PAGE = path.join(__dirname, 'public')
const STATIC = { '/': 'index.html', '/app.js': 'app.js', '/editor.js': 'editor.js', '/app.css': 'app.css' }
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' }
const MAX_WAIT_MS = 25_000
const MAX_EVENTS = 200
// A command in the workbench may build a project: give the plugin as long as its own run limit, and a little more
const WORK_MS = 130_000

const saved = (() => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return {} } })()
// Kept across sessions, so a bookmarked link keeps working
const token = typeof saved.token === 'string' && saved.token.length >= 32 ? saved.token : crypto.randomBytes(24).toString('hex')
const boot = crypto.randomUUID()
let port = 0
let last = 0
const events = []
let waiting = []
let lastPollAt = 0
let view = null
const pages = new Set()
// Workbench requests the page waits on, by id, until the plugin answers
const work = new Map()
let workId = 0

const json = (res, status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(body === undefined ? '' : JSON.stringify(body))
const since = after => ({ boot, last, events: events.filter(e => e.seq > after) })
const up = () => Date.now() - lastPollAt < MAX_WAIT_MS + 5000
const send = (res, msg) => res.write(`data: ${JSON.stringify(msg)}\n\n`)
const broadcast = msg => { for (const res of pages) send(res, msg) }

function push(ev) {
  events.push({ ...ev, seq: ++last })
  if (events.length > MAX_EVENTS) events.shift()
  const ready = waiting
  waiting = []
  for (const w of ready) { clearTimeout(w.timer); json(w.res, 200, since(w.after)) }
}

// Only this machine, by name (a page on another site resolving to 127.0.0.1 is turned away), with the token
function allowed(req, url) {
  const host = req.headers.host ?? ''
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  const origin = req.headers.origin
  if (origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) return false
  return req.headers['x-teachme-token'] === token || url.searchParams.get('t') === token
}

async function body(req) {
  let text = ''
  for await (const chunk of req) {
    text += chunk
    if (text.length > 4_000_000) throw new Error('too large')
  }
  return JSON.parse(text)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const file = req.method === 'GET' && STATIC[url.pathname]
  // The page itself holds no secret: it asks for the token's data once loaded
  if (file) {
    return fs.readFile(path.join(PAGE, file), (err, data) => err
      ? json(res, 404, { error: 'not found' })
      : res.writeHead(200, { 'content-type': TYPES[path.extname(file)], 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        // The editor's own stylesheet is let in by a nonce made fresh for each page load
        .end(file === 'index.html' ? String(data).replaceAll('{{nonce}}', crypto.randomBytes(16).toString('base64')) : data))
  }
  if (!allowed(req, url)) return json(res, 403, { error: 'forbidden' })

  // The plugin: long-polls the clicks, posts each new screen
  if (req.method === 'GET' && url.pathname === '/lesson/events') {
    lastPollAt = Date.now()
    const after = Number(url.searchParams.get('after')) || 0
    const wait = Math.min(Number(url.searchParams.get('wait')) || 0, MAX_WAIT_MS)
    if (events.some(e => e.seq > after) || !wait) return json(res, 200, since(after))
    const w = { res, after, timer: setTimeout(() => { waiting = waiting.filter(x => x !== w); json(res, 200, since(after)) }, wait) }
    waiting.push(w)
    req.on('close', () => { clearTimeout(w.timer); waiting = waiting.filter(x => x !== w) })
    return
  }
  if (req.method === 'POST' && url.pathname === '/lesson/view') {
    try {
      const m = await body(req)
      // Home's course list comes only when it changed; the page keeps the last one
      // A note is for the one message that carries it: kept, it would send the page Home on every later screen
      const library = m.library ?? (view?.library && { courses: view.library.courses })
      view = { screen: m.screen, dashboard: m.dashboard, ...(library ? { library } : {}) }
      json(res, 204)
      broadcast({ type: 'view', ...view, up: true })
    } catch {
      json(res, 400, { error: 'bad json' })
    }
    return
  }

  // The page: one stream of screens, and its clicks
  if (req.method === 'GET' && url.pathname === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
    pages.add(res)
    send(res, { type: 'view', ...(view ?? { screen: null }), up: up() })
    if (!view) push({ type: 'ready' })
    req.on('close', () => pages.delete(res))
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/press') {
    try {
      const m = await body(req)
      if (!m.press || typeof m.press !== 'object') return json(res, 400, { error: 'no press' })
      push({ type: 'press', press: m.press, t: Date.now() })
      json(res, 204)
    } catch {
      json(res, 400, { error: 'bad json' })
    }
    return
  }
  // The workbench: the page asks (list, read, save, run), the plugin does it in the practice folder and answers
  if (req.method === 'POST' && url.pathname === '/api/work') {
    let m
    try { m = await body(req) } catch { return json(res, 400, { error: 'bad json' }) }
    if (!['files', 'read', 'save', 'run'].includes(m?.op)) return json(res, 400, { error: 'bad op' })
    if (!up()) return json(res, 503, { error: 'Claude Code is not running' })
    const id = ++workId
    const timer = setTimeout(() => { work.delete(id); json(res, 504, { error: 'no answer from Claude Code' }) }, WORK_MS)
    work.set(id, { res, timer })
    req.on('close', () => { if (!res.writableFinished) { clearTimeout(timer); work.delete(id) } })
    push({ type: 'work', id, op: m.op, ...(typeof m.path === 'string' ? { path: m.path } : {}), ...(typeof m.text === 'string' ? { text: m.text } : {}), ...(typeof m.cmd === 'string' ? { cmd: m.cmd } : {}) })
    return
  }
  if (req.method === 'POST' && url.pathname === '/lesson/work') {
    let m
    try { m = await body(req) } catch { return json(res, 400, { error: 'bad json' }) }
    const w = work.get(m?.id)
    json(res, 204)
    if (!w) return
    clearTimeout(w.timer)
    work.delete(m.id)
    json(w.res, 200, m.result ?? {})
    return
  }
  json(res, 404, { error: 'not found' })
})

// The page learns when the plugin stops answering (Claude Code closed) and when it is back
let wasUp = false
setInterval(() => {
  const now = up()
  if (now !== wasUp) { wasUp = now; broadcast({ type: 'connection', up: now }) }
  for (const res of pages) res.write(': keep-alive\n\n')
}, 2000).unref()

function listen(at) {
  server.once('error', err => {
    // ponytail: a second session takes a random port and its own link; one shared server if two sessions get common
    if (err.code === 'EADDRINUSE' && at !== 0) return listen(0)
    console.error(`teachme web: ${err.message}`)
    process.exit(1)
  })
  server.listen(at, '127.0.0.1', () => {
    port = server.address().port
    fs.mkdirSync(DIR, { recursive: true })
    fs.writeFileSync(FILE, JSON.stringify({ port, token, pid: process.pid, url: `http://127.0.0.1:${port}/?t=${token}` }), { mode: 0o600 })
    console.log(JSON.stringify({ port }))
  })
}

const quit = () => {
  try { if (JSON.parse(fs.readFileSync(FILE, 'utf8')).pid === process.pid) fs.writeFileSync(FILE, JSON.stringify({ token }), { mode: 0o600 }) } catch { }
  process.exit(0)
}
process.on('SIGTERM', quit)
process.on('SIGINT', quit)
// The plugin holds stdin open; when Claude Code goes, stdin ends and so does the page's server
process.stdin.on('end', quit).resume()

listen(PORT)
