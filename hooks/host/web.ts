import type { EngineInterface } from 'claude-code'

import type { Dashboard, Press, Screen } from '../engine/types'
import type { Os } from './adapters'
import type { Card } from './library'
import type { Work, WorkResult } from './workbench'

type Endpoint = { url: string; token: string; link: string }
type Incoming = { seq: number; type: 'press'; press: Press; t: number } | { seq: number; type: 'ready' } | ({ seq: number; type: 'work' } & Work)

const WAIT_MS = 20_000

export type Web = {
  onPress: (p: Press, sentAt?: number) => void
  onReady: () => void
  onWork: (w: Work) => void
  ep?: Endpoint
  // The port of the server this session started: never another session's
  port?: number
  after: number
  boot?: string
  isPolling: boolean
  isUp: boolean
  isStarted: boolean
  wantsOpen: boolean
  hasOpened: boolean
}

export const newWeb = (onPress: Web['onPress'], onReady: Web['onReady'], onWork: Web['onWork']): Web =>
  ({ onPress, onReady, onWork, after: 0, isPolling: false, isUp: false, isStarted: false, wantsOpen: false, hasOpened: false })

async function home($: EngineInterface) {
  return ((await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')))?.replace(/\\/g, '/')
}

// The token is shared by every server (kept in web.json); the port is this session's own when it started one
async function find($: EngineInterface, port?: number): Promise<Endpoint | undefined> {
  const dir = await home($)
  if (!dir) return undefined
  try {
    const w = JSON.parse(await $.fs.read(`${dir}/.teachme/web.json`)) as { port?: number; token: string }
    const at = port ?? w.port
    if (!at) return undefined
    const url = `http://127.0.0.1:${at}`
    return { url, token: w.token, link: `${url}/?t=${w.token}` }
  } catch {
    return undefined
  }
}

// The server lives as long as this session: the engine ends the child on unload or reload
export async function start($: EngineInterface, w: Web) {
  if (w.isStarted) return
  w.isStarted = true
  const child = await $.process.open({ argv: ['node', `${$.plugin.root}/web/server.js`] })
    .catch(err => { w.isStarted = false; $.ui.log(`teachme: the web page did not start: ${err}`, { to: 'debug' }) })
  // The server's first line is {"port":N}, written after web.json: another session's server on 4747 is never picked
  const piece = child && await $.process.read({ token: child.token }).catch(() => undefined)
  if (piece && 'text' in piece) {
    try { w.port = (JSON.parse(piece.text) as { port?: number }).port } catch { }
  }
  w.ep = await find($, w.port)
}

export async function openBrowser($: EngineInterface, w: Web, os: Os) {
  w.ep ??= await find($, w.port)
  if (!w.ep) return undefined
  const argv = os === 'windows' ? ['cmd', '/d', '/c', 'start', '', w.ep.link] : [os === 'mac' ? 'open' : 'xdg-open', w.ep.link]
  await $.process.run(argv, { timeoutMs: 10_000 }).catch(() => undefined)
  w.hasOpened = true
  return w.ep.link
}

export const link = (w: Web) => w.ep?.link

export async function tick($: EngineInterface, w: Web) {
  if (w.isPolling) return
  w.isPolling = true
  try {
    w.ep ??= await find($, w.port)
    while (w.ep) {
      const ep = w.ep
      const wait = w.boot ? WAIT_MS : 0
      const res = await $.http.fetch(`${ep.url}/lesson/events?after=${w.after}&wait=${wait}`, { headers: { 'x-teachme-token': ep.token } }).catch(() => undefined)
      if (!res?.ok) { w.ep = undefined; w.isUp = false; w.boot = undefined; break }
      const body = JSON.parse(res.text) as { boot: string; last: number; events: Incoming[] }
      const isNew = body.boot !== w.boot
      w.boot = body.boot
      w.isUp = true
      const fresh = isNew ? [] : body.events
      w.after = body.last
      if (isNew) w.onReady()
      for (const e of fresh) {
        if (e.type === 'press') w.onPress(e.press, e.t)
        if (e.type === 'ready') w.onReady()
        if (e.type === 'work') w.onWork(e)
      }
    }
  } finally {
    w.isPolling = false
  }
}

export type Library = { courses: Card[]; note?: string }

export async function sendView($: EngineInterface, w: Web, screen: Screen | null, dashboard?: Dashboard, library?: Library) {
  const ep = w.ep
  if (!ep) return
  await $.http.fetch(`${ep.url}/lesson/view`, {
    method: 'POST', headers: { 'x-teachme-token': ep.token, 'content-type': 'application/json' },
    body: JSON.stringify({ screen, dashboard: dashboard ?? null, ...(library ? { library } : {}) }),
  }).catch(() => undefined)
}

export async function sendWork($: EngineInterface, w: Web, id: number, result: WorkResult) {
  const ep = w.ep
  if (!ep) return
  await $.http.fetch(`${ep.url}/lesson/work`, {
    method: 'POST', headers: { 'x-teachme-token': ep.token, 'content-type': 'application/json' },
    body: JSON.stringify({ id, result }),
  }).catch(() => undefined)
}
