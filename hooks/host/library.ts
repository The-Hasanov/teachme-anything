import type { EngineInterface } from 'claude-code'

import { dashboard } from '../engine/engine'
import { DIR, hasCourse, load } from './store'

// Every course this learner has, wherever its folder is: the web page's Home lists them, one click opens any
export type Card = { root: string; subject: string; goal: string; done: number; total: number; label: string; now?: string; at: number }

async function homeDir($: EngineInterface) {
  return ((await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')))?.replace(/\\/g, '/')
}

// New courses started from the web page live here, one folder each
export async function libraryRoot($: EngineInterface) {
  const home = await homeDir($)
  return home ? `${home}/TeachMe` : undefined
}

// A short, stable name for a text: course folders and registry files
export function hash(text: string) {
  let h = 5381
  for (const c of text) h = (h * 33 + c.codePointAt(0)!) >>> 0
  return h.toString(36)
}

// One file per course, so two sessions adding courses at once never overwrite each other's
async function registryDir($: EngineInterface) {
  const home = await homeDir($)
  return home ? `${home}/.teachme/courses` : undefined
}

async function registered($: EngineInterface): Promise<string[]> {
  const dir = await registryDir($)
  if (!dir) return []
  const roots: string[] = []
  for (const f of await $.fs.list(dir).catch(() => [])) {
    try {
      const { root } = JSON.parse(await $.fs.read(`${dir}/${f.name}`)) as { root?: unknown }
      if (typeof root === 'string') roots.push(root)
    } catch { }
  }
  return roots
}

export async function remember($: EngineInterface, root: string) {
  const dir = await registryDir($)
  if (!dir) return
  const file = `${dir}/${hash(root)}.json`
  if (await $.fs.read(file).then(() => true, () => false)) return
  await $.fs.write(file, JSON.stringify({ root }) + '\n').catch(() => undefined)
}

export async function cards($: EngineInterface, now: number): Promise<Card[]> {
  const all: Card[] = []
  for (const root of await registered($)) {
    if (!(await hasCourse($, root))) continue
    const l = await load($, root)
    if (!l.course) continue
    const d = dashboard({ state: l.state, course: l.course, segments: l.segments, now })
    const logs = await $.fs.list(`${root}/${DIR}/log`).catch(() => [])
    all.push({
      root, subject: l.course.subject, goal: l.course.goal,
      done: d?.overall.done ?? 0, total: d?.overall.total ?? 0, label: d?.overall.label ?? '',
      ...(l.state.pos ? { now: l.segments[l.state.pos.seg]?.title } : {}),
      at: Math.max(0, ...logs.map(f => f.mtimeMs)),
    })
  }
  // Most recently studied first: Continue is the top card
  return all.sort((a, b) => b.at - a.at)
}
