// The web page's server: only this machine with the token, clicks reach the plugin, screens reach the page.
//   node tests/web-server.cjs
const assert = require('assert')
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const raw = (port, opts) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, ...opts }, res => {
    let body = ''
    res.on('data', d => body += d)
    res.on('end', () => resolve({ status: res.statusCode, body }))
  })
  req.on('error', reject)
  req.end(opts.body)
})

;(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'teachme-web-'))
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'web', 'server.js')], { env: { ...process.env, TEACHME_HOME: home, TEACHME_PORT: '0' }, stdio: ['pipe', 'pipe', 'inherit'] })
  const { port } = await new Promise(r => child.stdout.once('data', d => r(JSON.parse(String(d)))))
  try {
    const file = JSON.parse(fs.readFileSync(path.join(home, 'web.json'), 'utf8'))
    assert.strictEqual(file.port, port)
    assert.match(file.url, new RegExp(`^http://127\\.0\\.0\\.1:${port}/\\?t=[0-9a-f]{48}$`))
    const auth = { 'x-teachme-token': file.token }
    const base = `http://127.0.0.1:${port}`

    // The page itself loads without the token; nothing else does
    assert.strictEqual((await raw(port, { path: '/' })).status, 200)
    assert.strictEqual((await raw(port, { path: '/server.js' })).status, 403)
    assert.strictEqual((await raw(port, { path: '/lesson/events' })).status, 403)
    assert.strictEqual((await raw(port, { path: '/lesson/events', headers: { ...auth, origin: 'http://evil.example' } })).status, 403)
    assert.strictEqual((await raw(port, { path: '/lesson/events', headers: { ...auth, host: `evil.example:${port}` } })).status, 403)
    assert.strictEqual((await raw(port, { path: '/api/press', method: 'POST', headers: { origin: base }, body: '{"press":{"action":"next"}}' })).status, 403)

    // A page opens: it gets an empty view, and the plugin hears it is ready
    const first = await (await fetch(`${base}/lesson/events?after=0&wait=0`, { headers: auth })).json()
    const ac = new AbortController()
    const stream = (await fetch(`${base}/api/stream?t=${file.token}`, { signal: ac.signal })).body.getReader()
    const messages = []
    const next = async () => {
      while (!messages.length) {
        const { value } = await stream.read()
        for (const m of String(Buffer.from(value)).split('\n\n')) if (m.startsWith('data: ')) messages.push(JSON.parse(m.slice(6)))
      }
      return messages.shift()
    }
    assert.deepStrictEqual(await next(), { type: 'view', screen: null, up: true })
    const ready = await (await fetch(`${base}/lesson/events?after=${first.last}&wait=1000`, { headers: auth })).json()
    assert.deepStrictEqual(ready.events.map(e => e.type), ['ready'])

    // The plugin draws a screen: the page gets it
    await fetch(`${base}/lesson/view`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ screen: { kind: 'step', title: 'Hi', actions: [] } }) })
    assert.deepStrictEqual(await next(), { type: 'view', screen: { kind: 'step', title: 'Hi', actions: [] }, up: true })

    // Home's note goes out once: the next screen keeps the course list but not the note
    const post = b => fetch(`${base}/lesson/view`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(b) })
    await post({ screen: null, library: { courses: [], note: 'still being written' } })
    assert.strictEqual((await next()).library.note, 'still being written')
    await post({ screen: { kind: 'step', title: 'Hi', actions: [] } })
    assert.deepStrictEqual((await next()).library, { courses: [] })

    // A click on the page waits in line for the plugin's long poll
    const polled = fetch(`${base}/lesson/events?after=${ready.last}&wait=5000`, { headers: auth }).then(r => r.json())
    assert.strictEqual((await raw(port, { path: '/api/press', method: 'POST', headers: { ...auth, origin: base, 'content-type': 'application/json' }, body: '{"press":{"action":"next"}}' })).status, 204)
    const afterPress = await polled
    assert.deepStrictEqual(afterPress.events.map(e => e.press), [{ action: 'next' }])
    ac.abort()

    // The workbench: the page's request waits for the plugin's answer
    const work = body => fetch(`${base}/api/work`, { method: 'POST', headers: { ...auth, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    assert.strictEqual((await work({ op: 'delete', path: 'x' })).status, 400)
    const asked = work({ op: 'read', path: 'stats.py', extra: 'dropped' }).then(r => r.json())
    const job = await (await fetch(`${base}/lesson/events?after=${afterPress.last}&wait=5000`, { headers: auth })).json()
    const e = job.events[0]
    assert.deepStrictEqual({ ...e, seq: undefined, id: undefined }, { type: 'work', op: 'read', path: 'stats.py', seq: undefined, id: undefined })
    await fetch(`${base}/lesson/work`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ id: e.id, result: { text: 'def f(): pass' } }) })
    assert.deepStrictEqual(await asked, { text: 'def f(): pass' })

    // When Claude Code goes, the server goes, keeping only the token so the link still works next time
    child.stdin.end()
    await new Promise(r => child.once('exit', r))
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(home, 'web.json'), 'utf8')), { token: file.token })
    console.log('web server: ok')
  } finally {
    child.kill()
    fs.rmSync(home, { recursive: true, force: true })
  }
})().catch(err => { console.error(err); process.exit(1) })
