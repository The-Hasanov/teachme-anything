
import * as example from './host/example'
import type { AgentSpawnArgs, AgentSpawnResult, EngineInterface, Register } from 'claude-code'

import { checked, current, dashboard, exploreTopics, level, press, screen, setupDone, snapshot, taught, withProject, lookBack } from './engine/engine'
import type { Ctx, Out } from './engine/engine'
import { replay } from './engine/engine'
import type { Build, Course, Effect, Explore, LogEvent, Phase, Press, ProjectPick, Reading, Requirement, Screen, Segment } from './engine/types'
import { skillState } from './engine/mastery'
import { migrate } from './engine/migrate'
import { milestoneErrors, phaseGaps, planErrors, replanErrors, unclear, unclearReading, untaught, validateCourse, validateProjectPhase, validateReading, validateSegment } from './engine/schema'
import { MANUAL, backUpScaffold, installPlan, isStaleScaffold, isTool, output, probeEnv, removeLesson, runCommand, runProbes, scaffold } from './host/adapters'
import type { Env, Os } from './host/adapters'
import { stats, statsText } from './engine/stats'
import { DIR, append, hasCourse, ignoreLocal, install, load, newLog, progressMarkdown, writeGuide } from './host/store'
import type { Log } from './host/store'
import { AUTHOR_MODEL, AUTHOR_PROMPT, DOCTOR_PROMPT, GENERIC_INTAKE, PLAIN_ENGLISH, SETUP_ADAPTERS, authorTask, courseTask, diagnose, extendTask, projectTask, readingTask } from './host/teacher'
import { verifySegment } from './host/verify'
import { newWeb, openBrowser, sendView, sendWork, start, tick } from './host/web'
import { doWork } from './host/workbench'
import type { Work } from './host/workbench'
import { cards, hash, libraryRoot, remember } from './host/library'
import type { Web } from './host/web'

const PLUGIN = 'teachme-anything'
const TOOL = (name: string) => `mcp__${PLUGIN}__${name}`
const OWN_TOOLS = new Set(['start_course', 'snapshot', 'progress', 'submit_segment', 'submit_course', 'build_with_me', 'submit_project', 'explore', 'submit_reading', 'open'].map(TOOL))


type Session = {
  root: string
  os: Os
  course?: Course
  segments: Record<string, Segment>
  state: ReturnType<typeof replay>
  log: Log
  metrics: Log
  env?: Env
  welcome: boolean
  progress?: boolean
  shelf?: boolean
  // An earlier step shown read-only (Previous, or a finished lesson opened from the path); the log never changes for it
  peek?: { seg: string; step: number }
  // The section each reading was left at, so it reopens there
  lastSection?: Record<string, number>
  busy?: string
  preparing?: string
  prepAgent?: string
  prepError?: string
  prepSince?: number
  healAgent?: string
  // The learner pressed Install everything: the doctor's calls run without a prompt until it ends
  installApproved?: boolean
  build?: Build & { open: boolean; agent?: string }
  explore?: Explore
  // The author writing a reading for Explore; it runs on when Explore is closed
  writer?: { topic: string; agent: string }
  readings?: Record<string, Reading>
  lastProbes?: { id: string; ok: boolean; got: string }[]
  rewrite?: Set<string>
  // Ask: the prompt sent to the agent for this step, the turn that answers it, and its answer
  asking?: { step: string; prompt: string; question?: string; turn?: string; answer?: string }
  // The position as last written to .teachme/position.md, and as last pointed to from a chat message
  position?: string
  sentPosition?: string
  // This session's id in .teachme/session.lock; passive while a newer session drives this folder
  lockId?: string
  passive?: boolean
}

let sess: Session | undefined
let web: Web | undefined

function webFor($: EngineInterface) {
  web ??= newWeb((p, t) => { void dispatch($, p, t) }, () => {
    void refresh($)
    // No course here yet is fine: /tutor opens Home
    if (web?.wantsOpen && !web.hasOpened) void probeEnvCached($).then(env => web && openBrowser($, web, env.os))
  }, w => { void work($, w) })
  return web
}

// The workbench always works in the practice folder of the step on screen
async function work($: EngineInterface, w: Work) {
  const s = sess
  const dir = s ? practiceDir(s, current(await ctx($))?.seg) : undefined
  const result = await doWork($, dir, w, s?.os ?? (await probeEnvCached($)).os).catch(err => ({ error: String(err) }))
  if (web) await sendWork($, web, w.id, result)
  if (w.op === 'save' || w.op === 'run') void metric($, { kind: 'work', op: w.op, ...(result.error ? { error: true } : {}) })
}

// The lesson lives in the browser: start its server and open it once per session
async function showWeb($: EngineInterface, again = false) {
  const w = webFor($)
  w.wantsOpen = true
  const isFound = !!w.ep
  await start($, w)
  // The screen drawn before the page was found goes to it now
  if (!isFound && w.ep && sess) await refresh($)
  if (w.isUp && (again || !w.hasOpened)) return openBrowser($, w, (await probeEnvCached($)).os)
  return undefined
}

// Home: every course, most recent first. Loading them all is slow, so it is sent only when asked for or changed
async function sendLibrary($: EngineInterface, note?: string) {
  if (!web) return
  const all = await cards($, await $.clock.now())
  await sendView($, web, sess ? screen(await ctx($)) : null, sess ? dashboard(await ctx($)) : undefined, { courses: all, ...(note ? { note } : {}) })
}

// One course drives the session at a time; a lesson being written belongs to the course that asked for it
const busyWith = (s: Session) => s.preparing || s.busy || s.writer || s.build?.stage === 'planning'

async function switchTo($: EngineInterface, root: string) {
  if (sess?.root === root) return refresh($)
  if (sess && busyWith(sess)) return sendLibrary($, `${sess.course?.subject ?? 'Your course'} is still being written. Switch when it is ready, in about a minute.`)
  await lessonEnded($)
  sess = undefined
  await open($, root)
  if (sess) await takeLock($, sess)
}

async function learnNew($: EngineInterface, subject: string) {
  const base = await libraryRoot($)
  if (!base) return sendLibrary($, 'Teach Me could not find your home folder to keep new courses in.')
  const root = `${base}/${courseFolder(subject)}`
  if (await hasCourse($, root)) return switchTo($, root)
  if (sess && busyWith(sess)) return sendLibrary($, `${sess.course?.subject ?? 'Your course'} is still being written. Start ${subject} when it is ready, in about a minute.`)
  await lessonEnded($)
  sess = undefined
  await startCourse($, subject, root)
  if (sess) await takeLock($, sess)
}

async function deviceOf($: EngineInterface) {
  let id = (await $.store.get('device')) as string | undefined
  if (!id) { id = `d${Math.random().toString(36).slice(2, 10)}`; await $.store.set('device', id) }
  return id
}

async function ctx($: EngineInterface): Promise<Ctx> {
  const s = sess!
  return { state: s.state, course: s.course, segments: s.segments, now: await $.clock.now(), welcome: s.welcome, busy: s.busy, progress: s.progress, shelf: s.shelf, peek: s.peek, readings: s.readings && Object.values(s.readings).map(r => ({ id: r.id, topic: r.topic, read: s.state.read[r.id]?.length ?? 0, total: r.sections.length })), preparing: !!s.preparing, prepSince: s.preparing ? s.prepSince : undefined, prepError: s.prepError, build: s.build?.open ? s.build : undefined, explore: s.explore, asked: askedHere(s) }
}

const askedHere = (s: Session) => {
  const a = s.asking
  return a && s.state.aside && s.state.pos && s.segments[s.state.pos.seg]?.steps[s.state.pos.step]?.id === a.step
    ? { ...(a.question ? { question: a.question } : {}), ...(a.answer ? { answer: a.answer } : {}) } : undefined
}

// One poller per folder: a second one would keep polling and dispatch every press twice
const practiceDir = (s: Session, seg?: Segment) => seg?.practice ? `${s.root}/${seg.practice.dir}` : undefined

async function metric($: EngineInterface, m: Record<string, unknown>) {
  if (sess) void append($, sess.metrics, [{ ts: await $.clock.now(), ...m }])
}

async function refresh($: EngineInterface) {
  const s = sess
  if (!s) return
  const c = await ctx($)
  const sc = screen(c)
  if (web) void sendView($, web, sc, dashboard(c))
  // Best effort: a button press does not wait for it
  void writePosition($, s, c)
}

// Where the learner is, in one file kept up to date, so the chat carries a pointer and not the whole text.
// Only in a course folder: Explore or Build with me in an empty one leaves no .teachme/ behind
const positionPath = (s: Session) => `${s.root}/${DIR}/position.md`
// Relative to the course folder, the agent's own: the instructions and .teachme/CLAUDE.md say what it is
// The course may live outside the session's folder (opened from Home): then the agent gets absolute paths
let here: string | undefined
const teachme = (s: Session) => s.root === here ? DIR : `${s.root}/${DIR}`
const pointer = (s: Session) => `<tchm>${teachme(s)}/position.md</tchm>`
async function writePosition($: EngineInterface, s: Session, c: Ctx) {
  if (!s.course || s.passive) return
  const text = snapshot(c)
  if (text === s.position) return
  const first = s.position === undefined
  s.position = text
  if (first) { await ignoreLocal($, s.root); await writeGuide($, s.root) }
  await $.fs.write(positionPath(s), `${text}\n`).catch(err => $.ui.log(`teachme: position write failed: ${err}`, { to: 'debug' }))
}

async function commit($: EngineInterface, out: Out) {
  const s = sess!
  if (out.events.length) {
    s.state = out.events.reduce((st, e) => replayOne(st, e), s.state)
    void append($, s.log, out.events)
  }
  await refresh($)
  if (out.events.length && s.course) void $.fs.write(`${s.root}/PROGRESS.md`, progressMarkdown(s.course, s.state, out.events.at(-1)!.ts)).catch(() => undefined)
  for (const fx of out.effects) void run($, fx)
}

const replayOne = (st: Session['state'], e: LogEvent) => replay([e], st)

export async function dispatch($: EngineInterface, p: Press, sentAt?: number) {
  const action = 'action' in p ? p.action : undefined
  if (action === 'library') return sendLibrary($)
  if (action?.startsWith('course:')) return switchTo($, action.slice('course:'.length))
  if (action?.startsWith('new:') && action.slice(4).trim()) return learnNew($, action.slice(4).trim().slice(0, 80))
  const s = sess
  if (!s) return
  const t0 = await $.clock.now()
  if (s.explore) return explorePress($, p)
  if (s.build?.open) return buildPress($, p)
  if ('action' in p && p.action === 'tutor') return void await lessonTutor($)
  if ('action' in p && p.action === 'progress') { s.progress = true; return refresh($) }
  if ('action' in p && p.action === 'back') s.asking = undefined
  if (s.progress) { if ('action' in p && p.action === 'back') { s.progress = false; await refresh($) } return }
  if ('action' in p && p.action === 'readings') { s.shelf = true; return refresh($) }
  if (s.shelf) {
    const action = 'action' in p ? p.action : undefined
    if (action === 'back') { s.shelf = false; return refresh($) }
    if (action === 'explore' || action?.startsWith('read:')) s.shelf = false
    else return
  }
  if (s.peek) {
    const action = 'action' in p ? p.action : undefined
    if (action === 'back') { s.peek = undefined; return refresh($) }
    const i = action === 'prev' || action === 'peek-next' ? lookBack(await ctx($), s.peek.seg, s.peek.step, action === 'prev' ? -1 : 1) : undefined
    if (i !== undefined) { s.peek = { ...s.peek, step: i }; await refresh($) }
    if (action?.startsWith('redo:')) s.peek = undefined
    else if (!action?.startsWith('open:')) return
  }
  if (s.welcome && 'action' in p && (p.action === 'continue' || p.action === 'curriculum')) {
    const out = press(await ctx($), p)
    s.welcome = false
    await commit($, out)
  } else {
    await commit($, press(await ctx($), p))
  }
  const t1 = await $.clock.now()
  void metric($, { kind: 'press', press: p, ms: t1 - t0, ...(sentAt ? { fromView: t1 - sentAt } : {}) })
}

// The effects run() handles. tests/invariants checks that the engine asks for no other; run() throws on one it can't do.
export const HANDLED_EFFECTS: readonly Effect['kind'][] = ['check', 'escalate', 'setup', 'heal', 'practice', 'prepare', 'remedy', 'ask', 'restart', 'explore', 'peek', 'extend']

async function run($: EngineInterface, fx: Effect) {
  const s = sess!
  try {
    if (!HANDLED_EFFECTS.includes(fx.kind)) throw new Error('no handler for this effect')
    if (fx.kind === 'check') {
      const at = current(await ctx($))
      const dir = practiceDir(s, at?.seg)
      if (!at?.step.check || !dir) return
      s.busy = 'Checking…'
      await refresh($)
      const t0 = await $.clock.now()
      const results = await runProbes($, dir, at.step.check.probes)
      s.lastProbes = results
      s.busy = undefined
      void metric($, { kind: 'check', step: at.step.id, ms: (await $.clock.now()) - t0 })
      return commit($, checked(await ctx($), at.step.id, results))
    }
    if (fx.kind === 'escalate') {
      const at = current(await ctx($))
      if (!at || !s.course) return
      const dir = practiceDir(s, at.seg)
      const all = s.lastProbes ?? (dir && at.step.check ? await runProbes($, dir, at.step.check.probes) : [])
      const d = await diagnose($, s.course, at.step, fx.probe, fx.got, all)
      void metric($, { kind: 'escalate', step: at.step.id, ms: d.ms, model: d.model, usage: d.usage })
      return commit($, taught(await ctx($), fx.esc, d))
    }
    if (fx.kind === 'setup') return runSetup($)
    if (fx.kind === 'heal') return heal($)
    if (fx.kind === 'practice') return ensurePractice($, fx.dir, fx.seg)
    if (fx.kind === 'prepare') return prepare($, fx.after, fx.seg)
    if (fx.kind === 'extend') return extend($, fx.after)
    if (fx.kind === 'remedy') return remedy($, fx.tag, fx.skill)
    if (fx.kind === 'ask') return ask($, fx.question)
    if (fx.kind === 'restart') return restartPractice($, fx.segs, fx.fresh)
    if (fx.kind === 'explore') return void await openExplore($, fx.topic)
    if (fx.kind === 'peek') { s.peek = { seg: fx.seg, step: fx.step }; return void await refresh($) }
    throw new Error('no handler for this effect')
  } catch (err) {
    s.busy = undefined
    $.ui.log(`teachme: ${fx.kind} failed: ${err}`, { to: 'debug' })
    await refresh($)
  }
}

// Ask: the step goes to the agent in the chat, and its answer shows under the step too (#14)
async function ask($: EngineInterface, question?: string) {
  const s = sess!
  const at = current(await ctx($))
  if (!at) return
  const prompt = [
    question ? `About the Teach Me step "${at.step.title}": ${question}` : `Explain the idea behind the Teach Me step "${at.step.title}" in more depth.`,
    'Follow the explain-step way: never give away an answer the learner has not found yet. Up to 6 short sentences, plain words, no headings.',
    pointer(s),
  ].join('\n\n')
  s.asking = { step: at.step.id, prompt, ...(question ? { question } : {}) }
  await refresh($)
  // This prompt carries the pointer: the chat hook it passes through, and the next message, need not add one
  s.sentPosition = s.position
  void metric($, { kind: 'ask', step: at.step.id, own: !!question })
  const r = await $.prompt.submit({ text: prompt })
  if (r.drop && s.asking?.prompt === prompt) { s.asking = { ...s.asking, answer: `Ask in the chat. Your place here is kept. (${r.drop})` }; await refresh($) }
}

async function ensurePractice($: EngineInterface, rel: string, segId?: string) {
  const s = sess!
  const dir = `${s.root}/${rel}`
  const seg = (segId ? s.segments[segId] : undefined) ?? Object.values(s.segments).find(g => g.practice?.dir === rel)
  if (seg?.practice && await needsScaffold($, s, dir, seg)) await scaffold($, dir, seg.practice.scaffold, s.os)
  // The system's part of a milestone: boilerplate, wiring and tests, written once into the learner's folder
  if (seg?.practice?.adds && !s.state.added[seg.id]) {
    const bad = await scaffold($, dir, seg.practice.adds, s.os)
    if (bad) { $.ui.log(`teachme: adds for ${seg.id} failed: ${bad}`, { to: 'debug' }); void metric($, { kind: 'adds-failed', seg: seg.id }) }
    else await commit($, { events: [{ ts: await $.clock.now(), type: 'added', seg: seg.id }], effects: [] })
  }
  await refresh($)
}

async function restartPractice($: EngineInterface, segs: readonly string[], fresh = false) {
  const s = sess!
  const stamp = await $.clock.now()
  for (const id of segs) {
    const seg = s.segments[id]
    if (!seg || inProject(s, id)) continue
    const dir = seg.practice && `${s.root}/${seg.practice.dir}`
    if (dir && await $.fs.exists(dir)) await backUpScaffold($, dir, seg.practice!.scaffold, `${dir}.old-${stamp}`)
    if (fresh) await setAside($, id, stamp, dir)
    else if (dir) await scaffold($, dir, seg.practice!.scaffold, s.os)
  }
  void metric($, { kind: 'reset', segs, fresh })
  if (!fresh) return
  await refresh($)
  const order = s.course?.phases.flatMap(p => p.segments) ?? []
  const first = order.find(id => segs.includes(id) && !s.segments[id])
  if (first) await prepare($, order[order.indexOf(first) - 1] ?? '', first)
}

async function setAside($: EngineInterface, id: string, stamp: number, practiceDir?: string) {
  const s = sess!
  await $.fs.write(`${s.root}/${DIR}/scripts-old/${id}.${stamp}.json`, JSON.stringify(s.segments[id], null, 2) + '\n')
  await removeLesson($, `${s.root}/${DIR}/scripts/${id}.json`, s.os)
  delete s.segments[id]
  if (practiceDir) (s.rewrite ??= new Set()).add(practiceDir)
}

async function needsScaffold($: EngineInterface, s: Session, dir: string, seg: Segment) {
  if (!(await $.fs.exists(dir)) || s.rewrite?.delete(dir)) return true
  if (inProject(s, seg.id)) return false
  const learnerFiles = new Set(seg.steps.flatMap(x => x.open ? [x.open] : []))
  const read = (file: string) => $.fs.read(`${dir}/${file}`).catch(() => undefined)
  if (!(await isStaleScaffold(read, seg.practice!.scaffold, learnerFiles))) return false
  const backup = `${dir}.old-${await $.clock.now()}`
  await backUpScaffold($, dir, seg.practice!.scaffold, backup)
  void metric($, { kind: 'practice-rewritten', seg: seg.id, backup })
  return true
}

const inProject = (s: Session, segId: string) => !!s.course?.phases.some(p => p.project && p.segments.includes(segId))

async function runSetup($: EngineInterface) {
  const s = sess!
  if (!s.course || s.busy) return
  const now = async () => $.clock.now()
  const set = async (req: string, status: 'ok' | 'running' | 'missing' | 'failed', note?: string) =>
    commit($, { events: [{ ts: await now(), type: 'setup', req, status, ...(note ? { note } : {}) }], effects: [] })
  const t0 = await now()
  // Only finds what is there: installing waits for the learner's one click (Install everything)
  for (const r of s.course.setup) {
    if (s.state.setup[r.id]?.status === 'ok') continue
    await set(r.id, 'running')
    if (isToolReq(r)) {
      const version = await detect($, s, r)
      await (version ? set(r.id, 'ok', version) : set(r.id, 'missing', 'Not on this machine yet'))
      if (!version) break
    } else if (r.adapter === 'practice') {
      const segs = Object.values(s.segments).filter(g => g.practice && !inProject(s, g.id))
      for (const g of segs) if (!(await $.fs.exists(`${s.root}/${g.practice!.dir}`))) {
        const bad = await scaffold($, `${s.root}/${g.practice!.dir}`, g.practice!.scaffold, s.os)
        if (bad) { await set(r.id, 'failed', bad); return }
      }
      await set(r.id, 'ok', segs.map(g => g.practice!.dir).join(', '))
    } else if (r.adapter === 'verify') {
      const bad: string[] = []
      for (const g of Object.values(s.segments)) {
        const v = await verifySegment($, g, s.os)
        void metric($, { kind: 'verify', seg: g.id, ms: v.ms, ok: v.ok })
        if (!v.ok) { bad.push(...v.errors); delete s.segments[g.id] }
      }
      const n = Object.keys(s.segments).length
      await (bad.length ? set(r.id, 'failed', bad[0]) : set(r.id, 'ok', n ? `${n} ${n === 1 ? 'lesson' : 'lessons'} checked` : 'Each lesson is checked before you see it'))
    } else {
      await set(r.id, 'ok')
    }
  }
  void metric($, { kind: 'setup', ms: (await now()) - t0 })
  const first = s.course.phases[0]?.segments[0]
  if (first && !s.segments[first] && !['intake', 'placement'].includes(s.state.stage) && toolsReady(s)) await prepare($, '', first)
}

const toolsReady = (s: Session) => !!s.course?.setup.filter(isToolReq).every(r => s.state.setup[r.id]?.status === 'ok')

const remedies = new Set<string>()
const HEALING = 'Fixing your setup…'

async function recheck($: EngineInterface) {
  const s = sess
  if (!s?.course) return 'No Teach Me course in this folder.'
  if (s.busy === HEALING) s.busy = undefined
  await runSetup($)
  return s.course.setup.map(r => `${s.state.setup[r.id]?.status === 'ok' ? '✓' : '✗'} ${r.title}${s.state.setup[r.id]?.note ? `: ${s.state.setup[r.id]!.note}` : ''}`).join('\n')
}

const isToolReq = (r: Requirement) => isTool(r.adapter) || Array.isArray(r.check)

// A known tool's version from the engine's probe; any other tool from the check command the course names
async function detect($: EngineInterface, s: Session, r: Requirement) {
  if (isTool(r.adapter)) return s.env?.tools[r.adapter] || (s.env = envCache = await probeEnv($)).tools[r.adapter] || undefined
  const o = await output($, s.root, r.check!)
  return o.ok ? (o.out || o.err).trim().split('\n')[0]!.slice(0, 80) || 'found' : undefined
}

// Install everything: the learner's one click approves installing and configuring every item that is missing or
// failed. Known tools go through their install plan first; the doctor agent does the rest, with no more prompts.
async function heal($: EngineInterface) {
  const s = sess!
  if (!s.course || s.busy || s.healAgent) return
  const open = () => s.course!.setup.filter(r => ['missing', 'failed'].includes(s.state.setup[r.id]?.status ?? ''))
  s.installApproved = true
  void metric($, { kind: 'install-approved', items: open().map(r => r.id) })
  s.busy = HEALING
  for (const r of open().filter(isToolReq)) {
    for (const step of installPlan(r.adapter, s.os)) {
      await commit($, { events: [{ ts: await $.clock.now(), type: 'setup', req: r.id, status: 'running', note: step.label }], effects: [] })
      await runCommand($, s.root, step.argv)
      s.env = envCache = await probeEnv($)
      if (await detect($, s, r)) break
    }
  }
  s.busy = undefined
  await runSetup($)
  if (!open().length) return
  const failed = open().map(r => `- ${r.title} (adapter ${r.adapter}${r.check ? `, found by: ${r.check.join(' ')}` : ''}${r.why ? `, needed for: ${r.why}` : ''}${MANUAL[r.adapter] ? `, download: ${MANUAL[r.adapter]}` : ''}): ${s.state.setup[r.id]!.note ?? s.state.setup[r.id]!.status}`)
  s.busy = HEALING
  await refresh($)
  s.healAgent = RELAYING
  await spawnAgent($, {
    subagentType: `${PLUGIN}:doctor`, description: 'Teach Me: install and set up what the course needs',
    prompt: [
      `OS: ${s.os}. Folder: ${s.root}. Tools the engine found: ${JSON.stringify(s.env?.tools ?? {})}.`,
      'The learner pressed Install everything: they approved installing and configuring what these items need, so do it without asking. Your commands run without a permission prompt. Do nothing beyond these items.',
      'Setup items to make ✓:', ...failed,
    ].join('\n'),
  }, async r => {
    if (r.deny) { s.busy = undefined; s.healAgent = undefined; $.ui.log(`teachme: doctor not started: ${r.deny}`, { to: 'debug' }); await refresh($) }
    else s.healAgent = r.agentId
    void metric($, { kind: 'heal', items: failed.length, started: !r.deny })
  })
}

async function remedy($: EngineInterface, tag: string, skill?: string) {
  const s = sess!
  if (!s.course || remedies.has(tag)) return
  remedies.add(tag)
  const n = Object.keys(s.segments).filter(id => id.startsWith(`remedy-${tag}-`)).length + 1
  const belief = s.course.skills.flatMap(k => k.misconceptions).find(m => m.tag === tag)?.belief ?? tag
  const seen = Object.values(s.segments).flatMap(g => g.steps).filter(x => x.remedy === tag || x.wrong?.some(w => w.tag === tag)).map(x => `"${x.title}": ${x.body}`)
  await spawnAgent($, {
    subagentType: `${PLUGIN}:author`, model: AUTHOR_MODEL, description: 'Teach Me: a new angle for a mistake',
    prompt: [
      `Write segment "remedy-${tag}-${n}": two drill steps (drill: true, remedy: "${tag}", kind "mcq" or "predict", skill "${skill ?? ''}", no practice, no check) for this misconception: ${belief}.`,
      'Use an explanation angle and a contrasting example the learner has NOT seen. They already saw:', ...seen.slice(0, 6),
      `Learner snapshot:\n${snapshot(await ctx($))}`, `Course:\n${JSON.stringify(s.course)}`,
    ].join('\n'),
  }, r => { void metric($, { kind: 'remedy', tag, started: !r.deny }) })
}

// An agent spawned by the plugin's own code outside a hook (a press handled after its hook returned, a timer) runs under the plugin's own origin, and the engine skips all of this plugin's hooks for that
// agent's tool calls: its submit_segment then fails with "no tool.call hook answered this call" (#13). The ends of
// agents reach us all the same, so each agent is started from the turn.complete hook of a one-line relay agent:
// a hook frame of the engine's, under which its calls reach our tool.call hooks.
const RELAYING = 'relaying'
const relays = new Map<string, () => Promise<void>>()
type Spawned = Pick<AgentSpawnResult, 'agentId'> & { deny?: string }

async function spawnAgent($: EngineInterface, spec: AgentSpawnArgs, then: (r: Spawned) => void | Promise<void>): Promise<Spawned> {
  const relay: Spawned = await $.agent.spawn({ subagentType: `${PLUGIN}:relay`, description: spec.description ?? 'Teach Me', prompt: 'Reply OK.' })
  if (relay.deny || !relay.agentId) { await then(relay.deny ? relay : { deny: 'the relay agent did not start' }); return relay }
  relays.set(relay.agentId, async () => { await then(await $.agent.spawn(spec)) })
  return relay
}

const authorEndReason = (answer: string) => {
  const said = answer.trim().split('\n').find(line => line.trim())?.trim().slice(0, 300)
  return said ? `the author stopped without submitting it, saying: ${said}` : 'the author stopped without submitting it and gave no reason'
}

async function prepare($: EngineInterface, after: string, target?: string) {
  const s = sess!
  if (!s.course || s.preparing) return
  const order = s.course.phases.flatMap(p => p.segments)
  const nextId = target ?? order[order.indexOf(after) + 1]
  if (!nextId || s.segments[nextId]) return
  // Lesson 1 is verified on this machine, so it waits for the tools; the setup starts it once they are all found
  if (nextId === order[0] && !toolsReady(s)) return
  const phase = s.course.phases.find(p => p.segments.includes(nextId))
  s.preparing = nextId
  s.prepError = undefined
  s.prepSince = await $.clock.now()
  s.prepAgent = undefined
  await refresh($)
  await spawnAgent($, {
    subagentType: `${PLUGIN}:author`, model: AUTHOR_MODEL, description: 'Teach Me: prepare the next lesson',
    prompt: authorTask(s.course, s.segments[after] ?? example.lists1, snapshot(await ctx($)), nextId, phase?.title ?? '', taughtSkills(s)),
  }, async r => {
    if (r.deny) { s.preparing = undefined; $.ui.log(`teachme: author not started: ${r.deny}`, { to: 'debug' }); await refresh($) }
    else if (s.preparing === nextId) s.prepAgent = r.agentId
    void metric($, { kind: 'prepare', seg: nextId, started: !r.deny })
  })
}

const taughtSkills = (s: Session) => [...new Set(Object.values(s.segments).flatMap(g => g.skills))]
const EXTENDING = '+next'

async function extend($: EngineInterface, after: string) {
  const s = sess!
  if (!s.course || s.preparing) return
  const taught = new Set(taughtSkills(s))
  const untaughtSkills = s.course.skills.filter(k => !taught.has(k.id)).map(k => k.id)
  s.preparing = EXTENDING
  s.prepError = undefined
  s.prepSince = await $.clock.now()
  s.prepAgent = undefined
  await refresh($)
  await spawnAgent($, {
    subagentType: `${PLUGIN}:author`, model: AUTHOR_MODEL, description: 'Teach Me: plan and write more lessons',
    prompt: extendTask(s.course, s.segments[after] ?? example.lists1, snapshot(await ctx($)), untaughtSkills),
  }, async r => {
    if (r.deny) { s.preparing = undefined; $.ui.log(`teachme: author not started: ${r.deny}`, { to: 'debug' }); await refresh($) }
    else if (s.preparing === EXTENDING) s.prepAgent = r.agentId
    void metric($, { kind: 'extend', after, untaught: untaughtSkills.length, started: !r.deny })
  })
}

async function submitSegment($: EngineInterface, input: { segment: unknown; newSkills?: Course['skills']; phases?: unknown }) {
  const s = sess
  if (!s?.course) return { ok: false, errors: ['no course in this folder'] }
  const known: Course = input.newSkills?.length ? { ...s.course, skills: [...s.course.skills, ...input.newSkills.filter(k => !s.course!.skills.some(x => x.id === k.id))] } : s.course
  const seg = input.segment as Segment
  const replan = input.phases === undefined ? [] : replanErrors(known, input.phases, seg?.id)
  const course: Course = input.phases === undefined || replan.length ? known : { ...known, phases: input.phases as Phase[] }
  const errors = [...replan, ...validateSegment(seg, course)]
  const project = course.phases.find(p => p.project && p.segments.includes(seg?.id))
  if (!errors.length) errors.push(...untaught(seg, Object.values(s.segments)), ...unclear(seg), ...phaseGaps(seg, course, Object.values(s.segments)), ...(project ? milestoneErrors(seg, project, Object.values(s.segments)) : []))
  // A rejection is kept, so a failed attempt says why instead of failing silently
  const reject = (errs: string[]) => {
    s.prepError = errs[0]
    void metric($, { kind: 'segment-rejected', seg: seg?.id, errors: errs.slice(0, 3) })
    return { ok: false, errors: errs }
  }
  if (errors.length) return reject(errors)
  const v = await verifySegment($, seg, s.os)
  if (!v.ok) return reject(v.errors)
  const phases = course.phases.map(p => p.segments.includes(seg.id) ? { ...p, skills: [...new Set([...p.skills, ...seg.skills])] } : p)
  s.course = { ...course, phases }
  s.segments[seg.id] = seg
  const extended = input.phases !== undefined && !known.phases.some(p => p.segments.includes(seg.id))
  if (s.preparing === seg.id || (s.preparing === EXTENDING && extended)) s.preparing = undefined
  await install($, s.root, s.course, [seg])
  void metric($, { kind: 'segment', seg: seg.id, verifyMs: v.ms, ...(input.phases ? { replanned: course.phases.length } : {}) })
  await refresh($)
  return { ok: true, id: seg.id }
}

async function open($: EngineInterface, root: string) {
  const device = await deviceOf($)
  const l = await load($, root)
  if (l.errors.length) $.ui.log(`teachme: ${l.errors.join('; ')}`, { to: 'debug' })
  sess = {
    root, os: (await probeEnvCached($)).os, course: l.course, segments: l.segments, state: l.state,
    log: newLog(root, device), metrics: newLog(root, device, 'metrics'), welcome: l.state.stage === 'lesson', env: await probeEnvCached($),
  }
  void remember($, root)
  await readings($, sess)
  await refresh($)
  await showWeb($)
  // A finished segment whose next one is missing: the author of an earlier session is gone, so write it now
  const done = l.state.done
  if (done && l.course) {
    const order = l.course.phases.flatMap(p => p.segments)
    const next = order[order.indexOf(done) + 1]
    if (next && !l.segments[next]) void prepare($, done)
  }
}

let envCache: Env | undefined
async function probeEnvCached($: EngineInterface) {
  envCache ??= await probeEnv($)
  return envCache
}

// A codebase course clones the repo into practice/: keep the clone out of the learner's git status
async function excludePractice($: EngineInterface, root: string) {
  const path = `${root}/.git/info/exclude`
  const text = await $.fs.read(path).catch(() => undefined)
  if (text !== undefined && !/^\/practice\/$/m.test(text)) await $.fs.write(path, `${text.replace(/\n?$/, '\n')}/practice/\n`)
}

async function generateCourse($: EngineInterface, subject: string, root: string, background?: string, project?: ProjectPick, codebase?: boolean) {
  const env = await probeEnvCached($)
  const id = subject.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'course'
  const provisional: Course = { format: 'teachme.course/1', id, subject, goal: subject, intake: GENERIC_INTAKE, skills: [], phases: [], setup: [] }
  const device = await deviceOf($)
  sess = {
    root, os: env.os, course: provisional, segments: {}, state: replay([]),
    log: newLog(root, device), metrics: newLog(root, device, 'metrics'), welcome: false, env, busy: codebase ? 'Reading the project and writing your course: about 3 minutes.' : 'Writing your course: about a minute.',
  }
  const t0 = await $.clock.now()
  void remember($, root)
  await commit($, { events: [{ ts: t0, type: 'course', course: id }], effects: [] })
  await showWeb($)
  const tools = Object.entries(env.tools).filter(([, v]) => v).map(([k, v]) => `${k} (${v})`).join(', ')
  const relay = await spawnAgent($, {
    subagentType: `${PLUGIN}:author`, model: AUTHOR_MODEL, description: `Teach Me: a new course on ${subject}`,
    prompt: courseTask(subject, `${env.os}; ${tools || 'no developer tools found'}`, { course: example.course, segment: example.lists1 }, background, project, codebase ? root : undefined),
  }, r => { void metric($, { kind: 'generate', subject, started: !r.deny, ...(codebase ? { codebase } : {}) }) })
  if (codebase) await excludePractice($, root)
  if (relay.deny) return { ok: false, reason: `the course author could not start: ${relay.deny}` }
  return { ok: true, course: subject, generating: true, ...(background ? { writtenFor: background } : {}), next: `The lesson view asks 3 questions while a course is written for this learner (${codebase ? 'about 3 minutes' : 'about a minute'}). Say one short line; nothing else to do.` }
}

// Explore: any topic, read freely from any screen. Readings are written on demand, kept in .teachme/read/, and never
// graded: the only thing logged is which sections were opened.
async function readings($: EngineInterface, s: Session) {
  if (s.readings) return s.readings
  const all: Record<string, Reading> = {}
  for (const f of await $.fs.list(`${s.root}/${DIR}/read`).catch(() => [])) {
    if (f.kind !== 'file' || !f.name.endsWith('.json')) continue
    const r = await $.fs.read(`${s.root}/${DIR}/read/${f.name}`).then(JSON.parse).catch(() => undefined)
    if (r && !validateReading(r).length) all[r.id] = r
  }
  return (s.readings = all)
}

function exploreHome(s: Session, all: Record<string, Reading>, note?: string): Explore {
  const library = Object.values(all).map(r => ({ id: r.id, topic: r.topic, read: s.state.read[r.id]?.length ?? 0, total: r.sections.length }))
  // Topics the readings point to next, then the course's own skills
  const suggest = [...new Set([...Object.values(all).flatMap(r => r.related), ...(s.course?.skills.map(k => k.title) ?? [])])]
  return { section: 0, library, suggest, ...(note ? { note } : {}) }
}

async function openExplore($: EngineInterface, topic?: string) {
  const root = await $.session.cwd()
  if (!sess && await hasCourse($, root)) await open($, root)
  if (!sess) {
    const env = await probeEnvCached($)
    const device = await deviceOf($)
    sess = { root, os: env.os, segments: {}, state: replay([]), log: newLog(root, device), metrics: newLog(root, device, 'metrics'), welcome: false, env }
  }
  const s = sess
  if (!s.explore) s.explore = exploreHome(s, await readings($, s))
  await showWeb($)
  if (topic?.trim()) await showTopic($, topic.trim())
  else await refresh($)
  return { ok: true, next: 'The lesson view shows the reading. Say one short line; nothing else to do.' }
}

// The agent opens a page of the lesson view for the learner: a lesson they reached, a reading's contents, the path or progress
async function openPage($: EngineInterface, input: { page?: string; name?: string }) {
  const s = sess
  if (!s?.course) return { error: 'No Teach Me course in this folder.' }
  const q = (input.name ?? '').trim().toLowerCase()
  const hit = (title: string, id: string) => !!q && (title.toLowerCase().includes(q) || id === q)
  const shown = async () => { await showWeb($); await refresh($); return { ok: true, next: 'The lesson view shows it. Say one short line; nothing else to do.' } }
  s.peek = undefined
  s.progress = input.page === 'progress'
  s.shelf = input.page === 'readings'
  if (input.page === 'readings') { s.explore = undefined; return shown() }
  if (input.page === 'progress') { s.explore = undefined; return shown() }
  if (input.page === 'path') { s.explore = undefined; await commit($, press(await ctx($), { action: 'curriculum' })); return shown() }
  if (input.page === 'lesson') {
    const reached = dashboard(await ctx($))?.phases.flatMap(p => p.lessons).filter(l => l.status === 'done' || l.status === 'now') ?? []
    const l = reached.find(x => hit(x.title, x.id))
    if (!l) return { error: `No lesson they reached matches "${input.name ?? ''}". Reached: ${reached.map(x => x.title).join(', ') || 'none yet'}.` }
    s.explore = undefined
    const out = press(await ctx($), { action: `open:${l.id}` })
    // The lesson under way, while they are in it, is already its step; anything else that opens nothing is an error
    if (!out.events.length && !out.effects.length && !(l.status === 'now' && s.state.stage === 'lesson')) return { error: `"${l.title}" could not be opened.` }
    await commit($, out)
    return shown()
  }
  if (input.page === 'reading') {
    const all = await readings($, s)
    const r = Object.values(all).find(x => hit(x.topic, x.id))
    if (!r) return { error: `No reading matches "${input.name ?? ''}". Readings: ${Object.values(all).map(x => x.topic).join(', ') || 'none yet'}. To write one, call explore with the topic.` }
    // Its contents, with what they read marked: they pick the section, so nothing counts as read until they open it
    s.explore = { ...(s.explore ?? exploreHome(s, all)), reading: r, section: Math.max(0, ...(s.state.read[r.id] ?? [])), contents: true, writing: undefined, note: undefined }
    return shown()
  }
  return { error: 'page is one of: lesson, reading, readings, path, progress.' }
}

async function showSection($: EngineInterface, r: Reading, section: number) {
  const s = sess!
  s.explore = { ...s.explore!, reading: r, section, contents: false, writing: undefined, note: undefined }
  s.lastSection = { ...s.lastSection, [r.id]: section }
  await commit($, { events: [{ ts: await $.clock.now(), type: 'read', reading: r.id, section }], effects: [] })
}

const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)

// One folder per subject: "C++", "C#" and "C" all slug to "c", and "日本語" to nothing, so a name the slug changed gets a hash of the subject
export function courseFolder(subject: string) {
  const name = subject.trim().toLowerCase()
  const s = slug(name)
  if (s === name.replace(/\s+/g, '-')) return s
  return `${s || 'course'}-${hash(name)}`
}

// An existing reading reopens where it was left in this session; one read before opens on its contents, so the
// learner picks the section (never dropped into new material and counted as read); a new topic is written first
async function showTopic($: EngineInterface, topic: string, deeper?: { reading: string; section: string }) {
  const s = sess!
  const all = await readings($, s)
  const found = Object.values(all).find(r => r.topic.toLowerCase() === topic.toLowerCase() || r.id === slug(topic))
  if (found && !deeper) {
    const left = s.lastSection?.[found.id]
    if (left !== undefined) return showSection($, found, left)
    const seen = s.state.read[found.id] ?? []
    if (!seen.length) return showSection($, found, 0)
    s.explore = { ...s.explore!, reading: found, section: Math.max(...seen), contents: true, writing: undefined, note: undefined }
    return refresh($)
  }
  if (s.writer) {
    s.explore = { ...s.explore!, note: `"${s.writer.topic}" is being written. It opens when it is ready; then ask for the next one.` }
    return refresh($)
  }
  s.writer = { topic, agent: RELAYING }
  s.explore = { ...exploreHome(s, all), writing: topic }
  await refresh($)
  const env = s.env ?? await probeEnvCached($)
  const tools = Object.entries(env.tools).filter(([, v]) => v).map(([k, v]) => `${k} (${v})`).join(', ')
  await spawnAgent($, {
    subagentType: `${PLUGIN}:author`, model: AUTHOR_MODEL, description: `Teach Me: a reading on ${topic}`,
    prompt: readingTask(topic, `${env.os}; ${tools || 'no developer tools found'}`, s.course ? snapshot(await ctx($)) : undefined, deeper),
  }, async r => {
    if (!s.writer) return
    if (!r.deny && r.agentId) { s.writer.agent = r.agentId; return }
    s.writer = undefined
    if (s.explore) s.explore = { ...s.explore, writing: undefined, note: `The reading could not start: ${r.deny ?? 'no agent'}` }
    await refresh($)
  })
  void metric($, { kind: 'reading', topic, ...(deeper ? { deeper: true } : {}) })
}

async function explorePress($: EngineInterface, p: Press) {
  const s = sess!
  const x = s.explore!
  const action = 'action' in p ? p.action : undefined
  // Close and Other topics leave a reading being written to finish: Explore lists it, and a toast says so
  if (action === 'back') { s.explore = undefined; return refresh($) }
  if (action === 'home') { s.explore = exploreHome(s, await readings($, s), x.writing ? `"${x.writing}" is listed here when it is ready.` : undefined); return refresh($) }
  const r = x.reading
  if (!r) {
    const pick = 'choose' in p ? exploreTopics(x)[p.choose - 1]?.topic : 'text' in p ? p.text.trim().slice(0, 120) : undefined
    return pick ? showTopic($, pick) : undefined
  }
  if (x.contents && 'choose' in p && r.sections[p.choose - 1]) return showSection($, r, p.choose - 1)
  if (action === 'read') { s.explore = { ...x, contents: false }; return refresh($) }
  if (action === 'contents') { s.explore = { ...x, contents: true }; return refresh($) }
  if (action === 'next' && x.section + 1 < r.sections.length) return showSection($, r, x.section + 1)
  if (action === 'prev' && x.section > 0) return showSection($, r, x.section - 1)
  if (action === 'deeper') {
    const sec = r.sections[x.section]!
    return showTopic($, `${r.topic}: ${sec.title}`, { reading: r.topic, section: sec.title })
  }
}

// A source that answers 404 or 410 does not exist. Anything else (no network, a site that refuses HEAD) is let through.
async function deadSources($: EngineInterface, r: Reading) {
  const urls = [...new Set(r.sections.flatMap(x => x.sources.map(src => src.url)))]
  const dead = await Promise.all(urls.map(async url => {
    const res = await $.http.fetch(url, { method: 'HEAD' }).catch(() => undefined) as { status?: number } | undefined
    return res && [404, 410].includes(res.status ?? 0) ? url : undefined
  }))
  return dead.filter((u): u is string => !!u).map(u => `source ${u} answers "not found": use a page that exists`)
}

async function submitReading($: EngineInterface, input: { reading: unknown }) {
  const s = sess
  if (!s) return { ok: false, errors: ['no Teach Me session in this folder'] }
  const r = input.reading as Reading
  const valid = validateReading(r)
  const errors = valid.length ? valid : unclearReading(r)
  if (errors.length) return { ok: false, errors }
  const examples: Segment = {
    format: 'teachme.script/1', id: r.id, title: r.topic, skills: [],
    steps: r.sections.flatMap((x, i) => x.code?.run ? [{ id: `section ${i + 1}`, kind: 'worked' as const, difficulty: 1 as const, title: x.title, body: '', code: x.code }] : []),
  }
  const v = await verifySegment($, examples, s.os)
  const bad = [...v.errors, ...await deadSources($, r)]
  if (bad.length) { void metric($, { kind: 'reading-rejected', id: r.id, errors: bad.slice(0, 3) }); return { ok: false, errors: bad } }
  await $.fs.write(`${s.root}/${DIR}/read/${r.id}.json`, JSON.stringify(r, null, 2) + '\n')
  ;(await readings($, s))[r.id] = r
  void metric($, { kind: 'reading-written', id: r.id, sections: r.sections.length, verifyMs: v.ms })
  s.writer = undefined
  if (s.explore?.writing) await showSection($, r, 0)
  else {
    if (s.explore && !s.explore.reading) s.explore = exploreHome(s, s.readings!, `"${r.topic}" is ready.`)
    void $.ui.toast(`Teach Me: "${r.topic}" is ready in Explore (key E).`)
    await refresh($)
  }
  return { ok: true, id: r.id, next: 'The reading is in. Stop now.' }
}

async function buildWithMe($: EngineInterface, a: { suggestions?: ProjectPick[]; idea?: string; subject?: string }) {
  const root = await $.session.cwd()
  if (!sess && await hasCourse($, root)) await open($, root)
  if (sess?.course && !sess.course.setup.length) return { ok: false, reason: 'The course is still being written. Try again in a minute.' }
  if (sess?.build?.stage === 'planning') { sess.build.open = true; await refresh($); return { ok: true, planning: sess.build.title } }
  if (!sess) {
    const env = await probeEnvCached($)
    const device = await deviceOf($)
    sess = { root, os: env.os, segments: {}, state: replay([]), log: newLog(root, device), metrics: newLog(root, device, 'metrics'), welcome: false, env }
  }
  const suggestions = (Array.isArray(a.suggestions) ? a.suggestions : []).filter(x => typeof x?.title === 'string' && typeof x?.pitch === 'string').slice(0, 4)
  sess.build = { stage: 'pick', suggestions, open: true }
  await showWeb($)
  const idea = a.idea?.trim()
  if (idea) await planProject($, { title: idea.slice(0, 120), pitch: idea.slice(0, 300), ...(a.subject ? { subject: a.subject } : {}) })
  else await refresh($)
  return { ok: true, next: idea ? 'The project is being planned (about a minute). Say one short line; nothing else to do.' : 'The learner picks a project in the lesson view, or types their own. Say one short line; nothing else to do.' }
}

async function buildPress($: EngineInterface, p: Press) {
  const s = sess!
  const b = s.build!
  if ('action' in p && p.action === 'back') {
    if (b.stage === 'planning') b.open = false
    else s.build = undefined
    return refresh($)
  }
  if (b.stage !== 'pick') return
  const text = 'text' in p ? p.text.trim() : ''
  const pick = 'choose' in p ? b.suggestions[p.choose - 1] : text ? { title: text.slice(0, 120), pitch: text.slice(0, 300) } : undefined
  if (pick) await planProject($, pick)
}

async function planProject($: EngineInterface, pick: ProjectPick) {
  const s = sess!
  void metric($, { kind: 'build-pick', title: pick.title, own: !s.build?.suggestions.includes(pick) })
  // No course here yet: write one that leads to this project
  if (!s.course) { s.build = undefined; await generateCourse($, pick.subject ?? pick.title, s.root, undefined, pick); return }
  s.build = { ...s.build!, stage: 'planning', title: pick.title, open: true, note: undefined }
  await refresh($)
  await spawnAgent($, {
    subagentType: `${PLUGIN}:author`, model: AUTHOR_MODEL, description: 'Teach Me: plan a project to build together',
    prompt: projectTask(s.course, snapshot(await ctx($)), pick),
  }, async r => {
    if (!s.build) return
    if (r.deny) { s.build = { ...s.build, stage: 'pick', note: 'Planning could not start. Pick again.' }; return refresh($) }
    s.build.agent = r.agentId
  })
}

async function submitProject($: EngineInterface, input: { phase: unknown; segment: unknown; newSkills?: Course['skills'] }) {
  const s = sess
  if (!s?.course) return { ok: false, errors: ['no course in this folder'] }
  const phase = input.phase as Phase
  const errors = validateProjectPhase(phase, s.course, input.newSkills ?? [])
  // Fit the learner's level: once they have answers, a project may bring in one skill they have not started, not more
  const lv = level(await ctx($))
  const fresh = Array.isArray(phase?.skills) ? phase.skills.filter(k => lv.notStarted.includes(k) || (input.newSkills ?? []).some(n => n.id === k)) : []
  if (lv.answers && fresh.length > 1) errors.push(`phase.skills has ${fresh.length} skills the learner has not started (${fresh.join(', ')}): at most one, taught before its task. They can use: ${lv.canUse.join(', ') || 'nothing yet'}`)
  if (!errors.length && (input.segment as Segment)?.id !== phase.segments[0]) errors.push(`segment must be the first milestone, "${phase.segments[0]}"`)
  if (errors.length) return { ok: false, errors }
  const before = s.course
  s.course = { ...before, phases: withProject(before, s.state, { id: phase.id, title: phase.title, brief: phase.brief, project: phase.project, skills: phase.skills, segments: phase.segments }) }
  const r = await submitSegment($, { segment: input.segment, ...(input.newSkills ? { newSkills: input.newSkills } : {}) })
  if (!r.ok) { s.course = before; return r }
  void metric($, { kind: 'project', phase: phase.id, milestones: phase.segments.length })
  const stage = s.state.stage
  if ((stage === 'curriculum' || stage === 'recap') && (s.state.done || !s.state.pos)) {
    s.build = undefined
    await commit($, press(await ctx($), { action: 'start' }))
  } else if (s.build) {
    s.build = { ...s.build, stage: 'ready', title: phase.title, open: true }
    await refresh($)
  }
  return { ok: true, id: phase.id, next: `Milestone 1 is installed. The next milestones are asked for as the learner gets there; nothing else to do now.` }
}

async function submitCourse($: EngineInterface, input: { course: unknown }) {
  const s = sess
  if (!s?.course || s.course.setup.length) return { ok: false, errors: ['no course is being written in this folder'] }
  const c = input.course as Course
  const errors = validateCourse(c)
  for (const r of Array.isArray(c?.setup) ? c.setup : []) {
    const custom = Array.isArray(r?.check) && r.check.length > 0 && r.check.every((a: unknown) => typeof a === 'string')
    if (!SETUP_ADAPTERS.includes(r?.adapter) && !custom) errors.push(`setup ${r?.id}: adapter must be one of ${SETUP_ADAPTERS.join(', ')}, or name another tool and give "check", the command that prints its version`)
  }
  if (Array.isArray(c?.setup) && c.setup.at(-1)?.adapter !== 'verify') errors.push('setup must end with the verify requirement')
  if (!errors.length) errors.push(...planErrors(c.phases))
  if (errors.length) return { ok: false, errors }
  // Placement questions are checked like a lesson: valid questions, and examples that print what they say
  if (c.placement?.length) {
    const check: Segment = { format: 'teachme.script/1', id: 'placement', title: 'Placement', skills: [...new Set(c.placement.map(q => q.skill).filter((k): k is string => !!k))], steps: c.placement }
    const bad = [
      ...c.placement.filter(q => !['mcq', 'predict'].includes(q.kind) || !q.skill).map(q => `placement ${q.id}: kind "mcq" or "predict", with a skill`),
      ...validateSegment(check, c).map(e => `placement: ${e}`),
    ]
    const v = bad.length ? undefined : await verifySegment($, check, s.os)
    if (bad.length || !v!.ok) return { ok: false, errors: bad.length ? bad : v!.errors.map(e => `placement: ${e}`) }
  }
  s.course = { ...c, id: s.course.id, intake: GENERIC_INTAKE }
  await install($, s.root, s.course, [])
  const t = await $.clock.now()
  s.busy = undefined
  await commit($, { events: s.course.setup.filter(r => isTool(r.adapter)).map(r => ({
    ts: t, type: 'setup' as const, req: r.id, status: s.env?.tools[r.adapter] ? 'ok' as const : 'missing' as const, ...(s.env?.tools[r.adapter] ? { note: s.env.tools[r.adapter]! } : {}),
  })), effects: [] })
  void metric($, { kind: 'course', id: s.course.id, skills: s.course.skills.length })
  // Lesson 1 is written from the learner's intake answers and placement check: now, if they are done, or when they are
  // A course with no placement questions has nothing to check: the learner waiting for them goes on to the setup
  if (s.state.stage === 'placement' && !s.course.placement?.length) await commit($, { events: press(await ctx($), { action: 'continue' }).events, effects: [] })
  if (!['intake', 'placement'].includes(s.state.stage)) {
    await runSetup($)
    await prepare($, '', s.course.phases[0]?.segments[0])
  }
  return { ok: true, next: 'The course is in. Stop now: lesson 1 is written for this learner once they have answered the intake.' }
}

// No course ships with Teach Me: every course is written for the learner who asks
async function startCourse($: EngineInterface, subject: string, root: string, who: { background?: string; codebase?: boolean } = {}) {
  if (await hasCourse($, root)) {
    if (!sess) await open($, root)
    return { ok: true, resumed: true, course: sess?.course?.subject, screen: sess ? screen(await ctx($)).kind : undefined }
  }
  if (sess?.root === root && sess.course && !sess.course.setup.length) return { ok: true, resumed: true, course: sess.course.subject, next: 'The course is being written; the learner answers the intake meanwhile.' }
  if (who.codebase) return generateCourse($, root.split(/[\\/]/).pop() || subject, root, who.background, undefined, true)
  return generateCourse($, subject, root, who.background)
}

export async function lessonRegister($: EngineInterface) {
  await $.tool.register({
    name: 'start_course', isDeferred: false,
    description: 'Teach Me: start or resume a course in this folder ("teach me <subject>"). The lesson view runs the course from then on; answer the learner\'s own questions briefly in chat.',
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'What the learner wants to learn, e.g. "Git"' },
        background: { type: 'string', description: 'What the learner said they already know, in their words, if they said it' },
        codebase: { type: 'boolean', description: 'true when the learner wants to learn the project in this folder ("teach me this codebase", "help me understand this repo"); subject is then its language or stack' },
      },
      required: ['subject'],
    },
  })
  await $.tool.register({
    name: 'snapshot', isDeferred: false,
    description: 'Teach Me: where the learner is now (step, skills, recent mistakes). Read it before answering a learning question.',
    inputSchema: { type: 'object', properties: {} },
  })
  await $.tool.register({
    name: 'progress', isDeferred: false,
    description: 'Teach Me: the progress of the learner, from their answers (accuracy, first-try rate, hints, time, learning curve, strengths, weaknesses). Also opens the Progress screen in the lesson view and pane.',
    inputSchema: { type: 'object', properties: {} },
  })
  await $.tool.register({
    name: 'submit_segment',
    description: 'Teach Me author: submit a lesson segment (teachme.script/1). It is validated and every check is run before it is cached. Returns {ok} or {errors}.',
    inputSchema: { type: 'object', properties: { segment: { type: 'object' }, newSkills: { type: 'array', items: { type: 'object' } }, phases: { type: 'array', items: { type: 'object' }, description: 'Optional re-plan: the whole new list of phases; only phases after the one of this segment may change. For more lessons after the last one, every phase stays and the new ones follow' } }, required: ['segment'] },
  })
  await $.tool.register({
    name: 'build_with_me', isDeferred: false,
    description: 'Teach Me: build a project together with the learner ("build with me"). Pass 3 project suggestions that fit their course and level, or the idea they named. The lesson view shows the choice; the project becomes the next phase of their course, milestone by milestone.',
    inputSchema: {
      type: 'object',
      properties: {
        suggestions: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, pitch: { type: 'string', description: 'One sentence: what it does and what they practise' }, subject: { type: 'string', description: 'Language or stack, e.g. "Rust"' } }, required: ['title', 'pitch'] } },
        idea: { type: 'string', description: 'The project the learner already named, in their words' },
        subject: { type: 'string', description: 'Language or stack for their idea, when there is no course in this folder' },
      },
    },
  })
  await $.tool.register({
    name: 'explore', isDeferred: false,
    description: 'Teach Me Explore: open a detailed reading on any topic in the lesson view and pane, to study freely with no questions or tests ("explain X in depth", "I want to read about X", "explore X"). Readings are written on demand, with examples run on this machine and sources. Works with or without a course here.',
    inputSchema: { type: 'object', properties: { topic: { type: 'string', description: 'The topic, as the learner said it. Leave it out to open the list of topics.' } } },
  })
  await $.tool.register({
    name: 'open', isDeferred: false,
    description: 'Teach Me: open a page of the lesson view, whenever you want to show the learner something in their course or they ask to open or see it ("open the ownership lesson", "show me the materials on ownership", "show my path"). page lesson: a lesson they reached, read-only; reading: an Explore reading\'s contents, so they pick the section; readings: the list of their Explore readings; path; progress.',
    inputSchema: {
      type: 'object',
      properties: {
        page: { type: 'string', enum: ['lesson', 'reading', 'readings', 'path', 'progress'] },
        name: { type: 'string', description: 'For lesson or reading: part of its title, e.g. "ownership"' },
      },
      required: ['page'],
    },
  })
  await $.tool.register({
    name: 'submit_reading',
    description: 'Teach Me author: submit a reading for Explore (teachme.read/1). It is validated, its examples are run and its sources checked before it is kept. Returns {ok} or {errors}.',
    inputSchema: { type: 'object', properties: { reading: { type: 'object' } }, required: ['reading'] },
  })
  await $.tool.register({
    name: 'submit_project',
    description: 'Teach Me author: submit a build-with-me project as a phase (id, title, brief, project folder, skills, milestone ids) with its first milestone segment. Validated and checked; returns {ok} or {errors}.',
    inputSchema: { type: 'object', properties: { phase: { type: 'object' }, segment: { type: 'object' }, newSkills: { type: 'array', items: { type: 'object' } } }, required: ['phase', 'segment'] },
  })
  await $.tool.register({
    name: 'recheck_setup',
    description: 'Teach Me doctor: run the setup checks again in the engine, on the PATH it started with. Returns each item as ✓ or ✗ with its note.',
    inputSchema: { type: 'object', properties: {} },
  })
  await $.tool.register({
    name: 'submit_course',
    description: 'Teach Me author: submit a new course (teachme.course/1) for the subject the learner asked for. It is validated; returns {ok, next} or {errors}.',
    inputSchema: { type: 'object', properties: { course: { type: 'object' } }, required: ['course'] },
  })
  await $.agent.register({ name: 'author', description: 'Writes Teach Me courses and lesson segments for one learner.', prompt: AUTHOR_PROMPT, tools: ['Read', 'Glob', 'Grep', TOOL('submit_course'), TOOL('submit_segment'), TOOL('submit_project'), TOOL('submit_reading')], model: AUTHOR_MODEL })
    .catch(err => $.ui.log(`teachme: author agent: ${err}`, { to: 'debug' }))
  await $.agent.register({ name: 'relay', description: 'Teach Me: starts the author or the doctor.', prompt: 'Reply OK, nothing else.', tools: [], model: 'haiku' })
    .catch(err => $.ui.log(`teachme: relay agent: ${err}`, { to: 'debug' }))
  await $.agent.register({ name: 'doctor', description: 'Finds why Teach Me or one of its setup items fails on this machine and fixes it. The only agent allowed to repair Teach Me files in .teachme/.', prompt: DOCTOR_PROMPT, tools: ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', TOOL('recheck_setup'), TOOL('snapshot')], model: 'sonnet' })
    .catch(err => $.ui.log(`teachme: doctor agent: ${err}`, { to: 'debug' }))
}

// One session drives a course folder at a time: the newest. session.lock says which, with a heartbeat.
// It never blocks: a new session always takes over, a crashed one's lock goes stale, and a session's end releases it
const LOCK_STALE = 30_000
const lockPath = (root: string) => `${root}/${DIR}/session.lock`
type Lock = { id: string; beat: number }
async function readLock($: EngineInterface, root: string): Promise<Lock | undefined> {
  const l = await $.fs.read(lockPath(root)).then(t => JSON.parse(t) as Lock, () => undefined).catch(() => undefined)
  return l?.id && typeof l.beat === 'number' ? l : undefined
}
const liveOther = (l: Lock | undefined, me: string, now: number) => !!l && l.id !== me && now - l.beat < LOCK_STALE

async function takeLock($: EngineInterface, s: Session) {
  const [me, now] = [await $.session.id(), await $.clock.now()]
  if (liveOther(await readLock($, s.root), me, now)) $.ui.toast('Teach Me: another Claude Code session already has this course open. This one takes over the lesson; the other stops updating it.')
  s.lockId = me
  s.passive = false
  await $.fs.write(lockPath(s.root), JSON.stringify({ id: me, beat: now })).catch(() => undefined)
}

async function heartbeat($: EngineInterface) {
  const s = sess
  if (!s?.course) return
  // A course started or opened after the session began takes the lock here
  if (!s.lockId) return takeLock($, s)
  const now = await $.clock.now()
  const passive = liveOther(await readLock($, s.root), s.lockId, now)
  if (passive !== !!s.passive) {
    s.passive = passive
    if (passive) $.ui.toast('Teach Me: a newer Claude Code session has this course open. Continue there; this one stops updating the lesson.')
    else { s.position = undefined; await refresh($) }
  }
  if (!passive) await $.fs.write(lockPath(s.root), JSON.stringify({ id: s.lockId, beat: now })).catch(() => undefined)
}

// The end of a session frees the folder at once; there is no delete, so an empty lock is a free one
export async function lessonEnded($: EngineInterface) {
  const s = sess
  if (!s?.lockId || s.passive) return
  const l = await readLock($, s.root)
  if (!l || l.id === s.lockId) await $.fs.write(lockPath(s.root), '').catch(() => undefined)
}

export async function lessonStarted($: EngineInterface, cwd: string) {
  here = cwd
  if (!(await hasCourse($, cwd))) await migrateMvp($, cwd)
  if (await hasCourse($, cwd)) {
    await open($, cwd)
    if (sess) await takeLock($, sess)
  }
  $.clock.every(10_000, () => heartbeat($))
  $.clock.every(2000, async () => { if (web) await tick($, web) })
  // While the next lesson is written, redraw so the seconds count shows it is alive
  $.clock.every(5000, async () => { if (sess?.preparing) await refresh($) })
}

async function migrateMvp($: EngineInterface, root: string) {
  const names = ['COURSE.md', 'ROADMAP.md', 'PROGRESS.md', 'GLOSSARY.md'] as const
  const text = await Promise.all(names.map(n => $.fs.read(`${root}/${n}`).catch(() => undefined)))
  const [courseMd, roadmap, progress] = text
  if (courseMd === undefined || progress === undefined) return
  const now = await $.clock.now()
  const { course, events } = migrate({ course: courseMd, ...(roadmap !== undefined ? { roadmap } : {}), progress }, now)
  if (validateCourse(course).length) return
  for (const [i, n] of names.entries()) if (text[i] !== undefined) await $.fs.write(`${root}/${DIR}/legacy/${n}`, text[i]!)
  await install($, root, course, [])
  await open($, root)
  await commit($, { events, effects: [] })
  const s = sess!
  const phase = course.phases.find(p => !p.skills.every(id => ['demonstrated', 'mastered'].includes(skillState(s.state, id, now)))) ?? course.phases[0]!
  void metric($, { kind: 'migrated', skills: course.skills.length, events: events.length })
  await prepare($, '', phase.segments[0])
}

const LIVE = ['pending', 'running', 'waiting', 'idle']

export async function isDoctor($: EngineInterface, agentId: string | undefined) {
  if (!agentId) return false
  const agent = await $.agent.list().then(all => all.find(a => a.id === agentId), () => undefined)
  return agent?.type === `${PLUGIN}:doctor` && LIVE.includes(agent.status)
}
const LEARNER_HISTORY = /\.teachme[\\/](log[\\/]|metrics)/
const BY_DOCTOR = ' The teachme-anything:doctor agent repairs broken Teach Me files.'

const writesTeachme = (command: string) =>
  /\.teachme[\\/]/.test(command) && /(>>?\s*['"]?[^\s'"]*\.teachme[\\/]|\brm\b|\bmv\b|\bsed\s+-i|\btee\b)/.test(command)

export function lessonGuard(tool: string, input: { file_path?: string; notebook_path?: string; command?: string }, isDoctor = false): string | undefined {
  const path = (input.file_path ?? input.notebook_path ?? '').replace(/\\/g, '/')
  const command = input.command ?? ''
  const isEdit = /^(Edit|Write|NotebookEdit)$/.test(tool)
  const touchesTeachme = isEdit ? /(^|\/)\.teachme\//.test(path) : tool === 'Bash' && writesTeachme(command)
  if (touchesTeachme && isDoctor && LEARNER_HISTORY.test(isEdit ? path : command)) return "The learner's history (.teachme/log/, metrics) is never changed, not even to repair it."
  if (touchesTeachme && !isDoctor) return isEdit ? `Teach Me state is written by the engine only: use its tools (snapshot, submit_segment).${BY_DOCTOR}` : `Teach Me state is written by the engine only.${BY_DOCTOR}`
  if (isEdit && sess && /(^|\/)practice\//.test(path)) return "That folder is the learner's practice work: the tutor never edits it."
  return undefined
}

export function lessonSection() {
  if (!sess?.course) return undefined
  const t = teachme(sess)
  const practice = sess.root === here ? 'practice/' : `${sess.root}/practice/`
  return {
    id: `${PLUGIN}:lesson`, scope: 'session' as const,
    text: `Teach Me course: ${sess.course.subject}${sess.root === here ? ', in this folder' : `, in ${sess.root}`}. The lesson view (engine) runs every step, answer and hint; never repeat its content. ` +
      'Answer the learner\'s own question in at most 3 short sentences, no headings or lists. ' + PLAIN_ENGLISH + ' ' +
      `What they see in the lesson view right now (the step, its code and choices, what they answered, or the reading or screen they have open) is in ${t}/position.md, rewritten by the engine on every change: read it before answering anything about the lesson. ` +
      `${pointer(sess)} at the end of a message is Teach Me, not the learner: it means that file changed since their last message. ` +
      `What each file in ${t}/ is: ${t}/CLAUDE.md. ` +
      'End by pointing them back to the step in the lesson view. ' +
      'When they want to study a topic in depth or freely, call explore with it instead of explaining at length. ' +
      'Explore readings are optional and never count as taught: when a step needs something no lesson taught them, explain the idea in the chat (never the answer); never send them to a reading for it, and never call a reading a lesson. ' +
      'Whenever you would show them something in the course (a lesson they reached, a reading\'s contents, their path or progress), and whenever they ask to open or see one, call open: the lesson view shows it, instead of you describing it. ' +
      `Never edit ${t}/ or ${practice}.`,
  }
}

export async function lessonTutor($: EngineInterface) {
  const opened = await showWeb($, true)
  return { text: opened ? `Teach Me opened in your browser: ${opened}` : 'Teach Me is starting in your browser; run /tutor again in a few seconds if it does not open.' }
}

export async function lessonBandText($: EngineInterface): Promise<string | undefined> {
  if (!sess?.course) return undefined
  const c = await ctx($)
  const at = current(c)
  const where = at ? ` · ${at.seg.title} ${at.index + 1}/${at.seg.steps.length}` : ` · ${c.state.stage}`
  if (sess.passive) return `Teach Me · ${sess.course.subject} · a newer Claude Code session has this course open`
  return `Teach Me · ${sess.course.subject}${where} · in your browser (/tutor)`
}

export const registerLesson: Register = on => {
  on('agent.offer', { agent: `${PLUGIN}:author` }, () => ({ isOffered: false }))
  on('agent.offer', { agent: `${PLUGIN}:relay` }, () => ({ isOffered: false }))

  on('tool.check', async ($, e, next) => OWN_TOOLS.has(e.tool) ? { decision: 'allow', reason: 'Teach Me engine tool' }
    : sess?.installApproved && e.agentId && e.agentId === sess.healAgent ? { decision: 'allow', reason: 'The learner pressed Install everything' } : next(e))

  on('tool.call', { tool: 'mcp__teachme-anything__start_course' }, async ($, e) => {
    const a = e as unknown as { subject: string; background?: string; codebase?: boolean }
    return { result: JSON.stringify(await startCourse($, a.subject, await $.session.cwd(), a)) }
  })
  on('tool.call', { tool: 'mcp__teachme-anything__snapshot' }, async $ => ({ result: sess ? snapshot(await ctx($)) : 'No Teach Me course in this folder.' }))
  on('tool.call', { tool: 'mcp__teachme-anything__progress' }, async $ => {
    if (!sess?.course) return { result: 'No Teach Me course in this folder.' }
    sess.progress = true
    await refresh($)
    return { result: statsText(sess.course, stats(sess.course, sess.state, await $.clock.now())) }
  })
  on('tool.call', { tool: 'mcp__teachme-anything__submit_segment' }, async ($, e) => ({ result: JSON.stringify(await submitSegment($, e as never)) }))
  on('tool.call', { tool: 'mcp__teachme-anything__submit_course' }, async ($, e) => ({ result: JSON.stringify(await submitCourse($, e as never)) }))
  on('tool.call', { tool: 'mcp__teachme-anything__build_with_me' }, async ($, e) => ({ result: JSON.stringify(await buildWithMe($, e as never)) }))
  on('tool.call', { tool: 'mcp__teachme-anything__recheck_setup' }, async $ => ({ result: await recheck($) }))
  on('tool.call', { tool: 'mcp__teachme-anything__explore' }, async ($, e) => ({ result: JSON.stringify(await openExplore($, (e as unknown as { topic?: string }).topic)) }))
  on('tool.call', { tool: 'mcp__teachme-anything__open' }, async ($, e) => ({ result: JSON.stringify(await openPage($, e as never)) }))
  on('tool.call', { tool: 'mcp__teachme-anything__submit_reading' }, async ($, e) => ({ result: JSON.stringify(await submitReading($, e as never)) }))
  on('tool.call', { tool: 'mcp__teachme-anything__submit_project' }, async ($, e) => ({ result: JSON.stringify(await submitProject($, e as never)) }))

  // The turn that answers Ask: its text holds the prompt sent
  on('turn.start', async ($, e, next) => {
    const a = sess?.asking
    if (a && !a.turn && !e.agentId && e.text.includes(a.prompt.slice(0, 120))) a.turn = e.turnId
    return next(e)
  })

  // The author of the next segment ended without a valid submit_segment: say so and offer a retry
  on('turn.complete', async ($, e, next) => {
    const a = sess?.asking
    if (a?.turn && a.turn === e.turnId && !e.agentId) {
      a.answer = e.answer.trim() || 'The answer is in the chat.'
      await refresh($)
    }
    const relayed = e.agentId ? relays.get(e.agentId) : undefined
    if (relayed) {
      relays.delete(e.agentId!)
      await relayed().catch(err => $.ui.log(`teachme: relayed spawn failed: ${err}`, { to: 'debug' }))
      return next(e)
    }
    const s = sess
    // The reading's author ended without a valid submit_reading: say so, and let the learner try again
    if (s?.writer && e.agentId && e.agentId === s.writer.agent) {
      void metric($, { kind: 'reading-failed', topic: s.writer.topic })
      if (s.explore) s.explore = { ...s.explore, writing: undefined, note: `The reading on "${s.writer.topic}" did not work this time. Open it again, or try another topic.` }
      s.writer = undefined
      await refresh($)
    }
    if (s?.build?.stage === 'planning' && e.agentId && e.agentId === s.build.agent) {
      void metric($, { kind: 'project-failed', title: s.build.title })
      s.build = { ...s.build, stage: 'pick', open: true, note: 'Planning did not work this time. Pick again, or describe it another way.' }
      await refresh($)
    }
    // The doctor finished: check the setup again, so its fix shows as ✓ or the item stays ✗ with a reason
    if (s?.healAgent && e.agentId === s.healAgent) {
      s.healAgent = undefined
      s.installApproved = false
      await recheck($)
    }
    if (s?.preparing && e.agentId && e.agentId === s.prepAgent) {
      s.prepError ??= authorEndReason(e.answer)
      $.ui.log(`teachme: the author ended without segment ${s.preparing}: ${s.prepError}`, { to: 'debug' })
      void metric($, { kind: 'prepare-failed', seg: s.preparing, reason: s.prepError })
      s.preparing = undefined
      s.prepAgent = undefined
      await refresh($)
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (!sess?.course || !e.text || e.text.startsWith('<')) return next(e)
    const c = await ctx($)
    // A question asked while Explore, Progress or an earlier step is open is not about the step in the lesson
    const onStep = !c.explore && !c.build && !c.progress && !c.peek
    if (sess.state.stage === 'lesson' && !sess.state.aside && onStep) {
      const at = current(c)
      await commit($, { events: [{ ts: await $.clock.now(), type: 'aside', on: true, ...(at ? { step: at.step.id } : {}) }], effects: [] })
    }
    // The position lives in one file; the message only says when it changed since the last one
    await writePosition($, sess, await ctx($))
    // A session a newer one took over points nowhere: the file is the other session's
    if (sess.passive || sess.position === sess.sentPosition) return next(e)
    sess.sentPosition = sess.position
    return next({ ...e, text: `${e.text}\n\n${pointer(sess)}` })
  })
}

export const _session = () => sess
export const _reset = () => { sess = undefined; web = undefined; envCache = undefined }
export { setupDone, DIR }
