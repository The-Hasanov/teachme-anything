import { expect, mock, test } from 'claude-code/testing'

import * as bigo from './fixtures/bigo'
import * as git from './fixtures/git'
import * as python from '../hooks/host/example'
import { apply, press, replay, screen } from '../hooks/engine/engine'
import type { Ctx } from '../hooks/engine/engine'
import type { Course, Press, Screen, Segment } from '../hooks/engine/types'
import { isStaleScaffold, judgeProbe } from '../hooks/host/adapters'
import { hash } from '../hooks/host/library'
import { courseFolder, lessonGuard } from '../hooks/lesson'

const ROOT = 'C:/learn'
// The kit resolves POSIX paths against the host drive (/tmp -> C:/tmp); undo that so a Linux run keys like its cwd.
// On a Linux or macOS host it resolves a drive path against the cwd (C:/learn -> /repo/C:/learn); undo that too.
const norm = (p: string) => p.replace(/\\/g, '/').replace(/^[A-Za-z]:(?=\/tmp\/)/, '').replace(/^\/.*\/(?=[A-Za-z]:\/)/, '')

type Run = (argv: readonly string[], cwd: string, path?: string) => { exitCode: number; stdout: string; stderr?: string } | undefined
const LINUX_ENV: Record<string, string> = { HOME: '/home/learner', SHELL: '/bin/zsh', PATH: '/usr/bin:/bin' }

type Reply = { status: number; text?: string } | undefined

// Agents start from the end of a relay agent (#13): the test ends each relay, and the agent it asked for starts
function agents($: Parameters<Parameters<typeof test>[1]>[0], on: Parameters<Parameters<typeof test>[1]>[1]) {
  const spawned: { prompt: string }[] = []
  const relays: string[] = []
  let n = 0
  on('agent.spawn', (_, e) => {
    const a = e as unknown as { subagent_type?: string; prompt: string }
    if (a.subagent_type === 'teachme-anything:relay') { relays.push(`r${++n}`); return { model: 'haiku', result: { agentId: `r${n}` } } }
    spawned.push(a)
    return { model: 'sonnet', result: { agentId: `a${spawned.length}` } }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  const end = (agentId: string, answer = 'OK') => $.turn.complete({ agentId, answer, durationMs: 1, isAborted: false, turnId: `t-${agentId}`, reason: 'answer' })
  const relay = async () => { while (relays.length) await end(relays.shift()!) }
  return { spawned, prompts: () => spawned.map(e => e.prompt), relays, relay, end }
}

// No course ships with Teach Me: a test starts from a fixture, as if its author had just written it
async function seed($: Parameters<Parameters<typeof test>[1]>[0], files: Record<string, string>, lib: { course: Course; segments: readonly Segment[] }) {
  files[`${ROOT}/.teachme/course.json`] = JSON.stringify(lib.course)
  for (const g of lib.segments) files[`${ROOT}/.teachme/scripts/${g.id}.json`] = JSON.stringify(g)
  return $.tool.call({ tool: 'mcp__teachme-anything__start_course', subject: lib.course.subject } as never)
}

// The browser page as a test sees it: the screens the plugin sends it, read as the text and buttons a learner
// sees, and clicks handed back through the same long poll the real page uses
type View = { screen: Screen | null; dashboard: { title: string } | null; library?: { courses: { root: string; subject: string }[]; note?: string } }
type Node = { text: string; key?: string }
const GLYPH = { ok: '✓', todo: '○', fail: '⚠', run: '…', now: '●', half: '◐', read: '📖' } as const

function read(sc: Screen | null | undefined): Record<'Text' | 'Markdown' | 'Code' | 'Button', Node[]> {
  const n: Record<'Text' | 'Markdown' | 'Code' | 'Button', Node[]> = { Text: [], Markdown: [], Code: [], Button: [] }
  const text = (...t: string[]) => n.Text.push(...t.map(x => ({ text: x })))
  if (!sc) { text('Say "teach me <subject>" to start.'); return n }
  const line = (l: NonNullable<Screen['lines']>[number]) => {
    if (l.action) { text(`${GLYPH[l.mark]} `); n.Button.push({ key: `line-${l.action}`, text: l.text }) } else text(`${l.sub ? '  ' : ''}${GLYPH[l.mark]} ${l.text}`)
    if (l.detail) text(`${l.sub ? '    ' : '  '}${l.detail}`)
  }
  if (sc.progress) sc.progress.action ? n.Button.push({ key: `act-${sc.progress.action}`, text: sc.progress.label }) : text(sc.progress.label)
  text('▎', sc.title)
  if (sc.body) n.Markdown.push({ text: sc.body })
  if (sc.compare) { n.Markdown.push({ text: sc.compare.text }); text(`Where it stops: ${sc.compare.stops}`) }
  if (sc.code) n.Code.push({ text: sc.code.source })
  if (sc.where) text(`Practice folder: ${sc.where.dir}${sc.where.file ? `/${sc.where.file}` : ''}`)
  if (sc.frame) {
    text(`Frame ${sc.frame.i + 1} of ${sc.frame.n}`)
    if (sc.frame.state) n.Code.push({ text: sc.frame.state })
    if (sc.frame.code) n.Code.push({ text: sc.frame.code })
    text(sc.frame.note)
  }
  if (sc.output !== undefined) text('▸ Output', ...sc.output.split('\n').map(l => l || ' '))
  if (sc.table) {
    const t = sc.table
    const w = t.columns.map((c, k) => Math.max(c.length, ...t.rows.map(r => r.cells[k]!.length + (r.at === k ? 1 : 0))))
    text(t.columns.map((c, k) => c.padEnd(w[k]!)).join('  '))
    for (const r of t.rows) text(r.cells.map((c, k) => (r.at === k ? `▸${c}` : c).padEnd(w[k]!)).join('  ') + (r.mark === 'right' ? '  ✓' : r.mark === 'wrong' ? '  ✗' : ''))
  }
  if (sc.built) {
    if (!sc.built.length) text('Press the lines in order.')
    sc.built.forEach((b, i) => text(`${i + 1}. ${b.text}${b.mark === 'right' ? '  ✓' : b.mark === 'wrong' ? '  ✗' : ''}`))
  }
  sc.lines?.forEach(line)
  for (const t of sc.tiles ?? []) text(t.value, t.label)
  if (sc.chart) text(sc.chart.label)
  for (const g of sc.groups ?? []) { text(g.title); g.lines.forEach(line) }
  const answered = sc.choices?.some(x => x.mark) || (sc.result && sc.result.tone !== 'info')
  for (const ch of sc.choices ?? []) {
    if (ch.used) text(`✓ ${ch.n}  ${ch.text}`)
    else if (ch.mark || answered) text(`${ch.mark === 'right' || ch.mark === 'key' ? '✓' : ch.mark === 'wrong' ? '✗' : ' '} ${ch.n}  ${ch.text}`)
    else n.Button.push({ key: `choose-${ch.n}`, text: `${ch.here ? '▸ ' : ''}${ch.done ? '✓ ' : ''}${ch.text}${ch.here ? ' (here)' : ''}` })
    if (ch.code && ch.code.trim() !== ch.text.trim()) n.Code.push({ text: ch.code })
    if (ch.mark && ch.why) text(`    ${ch.why}`)
  }
  if (sc.hint) text(`Hint ${sc.hint.level}. ${sc.hint.text}`)
  if (sc.result) {
    if (sc.result.tone === 'right' || sc.result.tone === 'wrong') text(`${sc.result.tone === 'right' ? '✓ ' : '⚠ '}${sc.result.text}`)
    else if (sc.result.tone === 'wait') text(`… ${sc.result.text}`)
    else n.Markdown.push({ text: sc.result.text })
  }
  for (const a of sc.actions) n.Button.push({ key: `act-${a.id}`, text: a.label })
  if (sc.more) { text('More'); n.Markdown.push({ text: sc.more }) }
  return n
}

function browser(clock: { advance: (ms: number) => Promise<void> }) {
  const views: View[] = []
  const answers = new Map<number, Record<string, unknown>>()
  const queue: object[] = []
  let seq = 0
  let waiting: ((r: Reply) => void) | undefined
  const deliver = (): Reply => {
    const events = queue.splice(0).map(e => ({ ...e, seq: ++seq }))
    return { status: 200, text: JSON.stringify({ boot: 'b1', last: seq, events }) }
  }
  const fetch = (url: string, body: string): Reply | Promise<Reply> => {
    if (url.endsWith('/lesson/view')) { views.push(JSON.parse(body)); return { status: 204 } }
    if (url.endsWith('/lesson/work')) { const m = JSON.parse(body); answers.set(m.id, m.result); return { status: 204 } }
    if (url.includes('wait=0')) return { status: 200, text: JSON.stringify({ boot: 'b1', last: seq, events: [] }) }
    return queue.length ? deliver() : new Promise<Reply>(r => { waiting = r })
  }
  // A click waits for the plugin's long poll: on its first one the plugin is still starting its poller
  const send = async (e: object) => {
    queue.push(e)
    for (let i = 0; i < 3 && queue.length; i++) {
      if (!waiting) { await clock.advance(2000); continue }
      const w = waiting
      waiting = undefined
      w(deliver())
    }
    await clock.advance(10)
  }
  const screen = () => views.at(-1)?.screen ?? null
  const all = (type: keyof ReturnType<typeof read>) => read(screen())[type]
  const match = (t: string, want?: string | RegExp) => want === undefined || (typeof want === 'string' ? t === want : want.test(t))
  return {
    views, answers, screen, send, fetch,
    press: async ({ key }: { key: string }) => send({ type: 'press', press: key.startsWith('choose-') ? { choose: Number(key.slice(7)) } : { action: key.replace(/^(act|line)-/, '') }, t: 0 }),
    input: async (text: string) => send({ type: 'press', press: { text }, t: 0 }),
    work: async (op: string, more: object = {}) => { await send({ type: 'work', id: seq + 1, op, ...more }); return answers.get(seq)! },
    findAll: async ({ type }: { type: string }) => all(type as keyof ReturnType<typeof read>),
    find: async ({ type, text }: { type: string; text?: string | RegExp }) => all(type as keyof ReturnType<typeof read>).find(x => match(x.text, text)),
    unmount: async () => undefined,
  }
}
type Page = ReturnType<typeof browser>
let current: Page | undefined
const page = async () => current!

function world(on: Parameters<Parameters<typeof test>[1]>[1], run?: Run, os: 'windows' | 'linux' = 'windows') {
  const files: Record<string, string> = {}
  const calls = { model: 0, runs: [] as string[] }
  const net: { fetch?: (url: string, init?: { method?: string; headers?: Record<string, string> }) => Reply | Promise<Reply> } = {}
  const clock = mock.clock(on, { now: Date.parse('2026-10-27T10:00:00Z') })
  const web = current = browser(clock)
  files[`${os === 'linux' ? '/home/learner' : 'C:/Users/learner'}/.teachme/web.json`] = JSON.stringify({ port: 7, token: 't', pid: 7 })
  mock.store(on, {})
  on('env.get', (_, e) => ({ value: os === 'linux' ? LINUX_ENV[e.name] : e.name === 'OS' ? 'Windows_NT' : e.name === 'USERPROFILE' ? 'C:/Users/learner' : undefined }))
  on('session.cwd', () => ({ value: ROOT }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'tutor' } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__teachme-anything__${e.name}` } }))
  on('agent.register', () => ({ value: { agent: 'teachme-anything:author' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.log', () => ({ value: undefined }))
  on('http.fetch', async (_, e) => {
    const r = e.url.startsWith('http://127.0.0.1:7/') ? await web.fetch(e.url, (e.init as { body?: string } | undefined)?.body ?? '{}') : await net.fetch?.(e.url, e.init)
    if (!r) throw new Error('ECONNREFUSED')
    return { value: { ok: r.status < 300, headers: {}, text: '', requestId: '', key: '', ...r } }
  })
  on('model.complete', () => { calls.model++; return { value: { isAnswered: true, text: '{"class":"misread","feedback":"x"}' } } })
  on('fs.exists', (_, e) => ({ value: Object.keys(files).some(f => f === norm(e.path) || f.startsWith(norm(e.path) + '/')) }))
  on('fs.read', (_, e) => {
    const t = files[norm(e.path)]
    if (t === undefined) throw new Error('ENOENT')
    return { value: t }
  })
  on('fs.write', (_, e) => { files[norm(e.path)] = e.text; return { value: undefined } })
  on('fs.list', (_, e) => {
    const dir = norm(e.path ?? ROOT) + '/'
    const names = [...new Set(Object.keys(files).filter(f => f.startsWith(dir)).map(f => f.slice(dir.length).split('/')[0]!))]
    return { value: names.map(name => ({ name, kind: files[dir + name] !== undefined ? 'file' : 'dir', size: 0, mtimeMs: 0, isLink: false })) }
  })
  // The web page's server is a child held open: never started in a test
  on('process.open', (_, e) => { calls.runs.push(`open ${e.argv.join(' ')}`); throw new Error('no child in tests') })
  on('process.run', (_, e) => {
    calls.runs.push(e.argv.join(' '))
    const r = run?.(e.argv, norm(e.init?.cwd ?? ROOT), e.init?.env?.PATH)
    if (r) return { value: { stderr: '', ...r, isStdoutTruncated: false, isStderrTruncated: false } }
    return { value: { exitCode: 0, stdout: e.argv[0] === 'git' && e.argv[1] === '--version' ? 'git version 2.55.0' : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  return { files, calls, net, clock, web }
}

test('teach me Git in an empty folder: course installed, shown in the browser, presses never call a model', async ($, on) => {
  const { files, calls } = world(on)
  const { prompts, relay } = agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  const started = await seed($, files, git)
  expect(JSON.parse(started.result as string)).toMatchObject({ ok: true, course: 'Git for teamwork' })
  expect(files[`${ROOT}/.teachme/course.json`]).toContain('"teachme.course/1"')
  expect(files[`${ROOT}/.teachme/scripts/branches-1.json`]).toContain('feature/login')

  const ui = await page()
  expect((await ui.find({ type: 'Text', text: /Git for teamwork/ }))?.text).toBe('Git for teamwork')
  expect(await ui.findAll({ type: 'Button' })).toHaveLength(3)
  await ui.press({ key: 'choose-1' })
  await ui.press({ key: 'choose-2' })
  await ui.press({ key: 'choose-1' })
  expect((await ui.find({ type: 'Text', text: /Your setup/ }))?.text).toBe('Your setup')
  // The setup ran with no press. This world answers every command with success, so the lessons' checks "pass before
  // the task": verify fails, and the doctor is one click away.
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toEqual(['Fix it for me', 'Check again'])
  // A lesson that fails its check is set aside, and lesson 1 is asked for again, written for this learner
  await relay()
  expect(prompts()).toEqual([expect.stringMatching(/Write segment "branches-1"[\s\S]*first lesson/)])
  await ui.unmount()

  expect(calls.model).toBe(0)
  const log = Object.entries(files).find(([f]) => f.includes('/.teachme/log/'))?.[1] ?? ''
  const events = log.trim().split('\n').map(l => JSON.parse(l))
  expect(events.slice(0, 4).map(e => e.type)).toEqual(['intake', 'intake', 'intake', 'stage'])
  expect(events.filter(e => e.type === 'setup' && e.status !== 'running').map(e => `${e.req}:${e.status}`)).toEqual(['git:ok', 'practice:ok', 'verify:failed'])
  expect(files[`${ROOT}/PROGRESS.md`]).toMatch(/Generated by Teach Me/)
})

test('nobody edits the engine state or the practice folder by hand', async ($, on) => {
  const { files } = world(on)
  on('tool.call', () => ({ result: 'ran' }))
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, files, git)
  const state = await $.tool.call({ tool: 'Write', file_path: `${ROOT}\\.teachme\\log\\d1.jsonl`, content: '{}' } as never)
  expect(state.deny).toMatch(/engine only/)
  const practice = await $.tool.call({ tool: 'Edit', file_path: `${ROOT}/practice/git-branches/app.py`, old_string: 'a', new_string: 'b' } as never)
  expect(practice.deny).toMatch(/practice work/)
  const bash = await $.tool.call({ tool: 'Bash', command: 'echo x > .teachme/course.json' } as never)
  expect(bash.deny).toMatch(/engine only/)
  const fine = await $.tool.call({ tool: 'Write', file_path: `${ROOT}/notes.md`, content: 'x' } as never)
  expect(fine.result).toBe('ran')
})

test('teach me this codebase: the author reads the repo, practice runs on a clone that git ignores', async ($, on) => {
  const { files } = world(on, argv => argv.join(' ') === 'php --version' ? { exitCode: 0, stdout: 'PHP 8.3.30 (cli)' } : undefined)
  files[`${ROOT}/.git/info/exclude`] = '# git ls-files --others --exclude-from=.git/info/exclude\n'
  const { prompts, relay } = agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  const r = await $.tool.call({ tool: 'mcp__teachme-anything__start_course', subject: 'Python', codebase: true } as never)
  expect(JSON.parse(r.result as string)).toMatchObject({ ok: true, generating: true, course: 'learn' })
  await relay()
  expect(prompts()[0]).toMatch(/the project in C:\/learn/)
  expect(prompts()[0]).toContain('["git","clone","--quiet","C:/learn","."]')
  expect(files[`${ROOT}/.git/info/exclude`]).toMatch(/\n\/practice\/\n$/)
  const ui = await page()
  await ui.press({ key: 'choose-1' }); await ui.press({ key: 'choose-2' }); await ui.press({ key: 'choose-1' })
  expect(await ui.find({ type: 'Text', text: /Reading the project.*about 3 minutes/ })).toBeTruthy()

  // A PHP project's tests need php: it is a setup item the engine detects, like node
  const course = {
    format: 'teachme.course/1', id: 'learn', subject: 'learn', goal: 'find your way around', intake: [],
    skills: [{ id: 'routes', title: 'Routes', type: 'code', prereqs: [], misconceptions: [] }],
    phases: [{ id: 'map', title: 'The map', skills: ['routes'], segments: ['map-1'] }],
    setup: [{ id: 'php', title: 'PHP', adapter: 'php', where: 'local' }, { id: 'verify', title: 'Checked on your machine', adapter: 'verify', where: 'local' }],
  }
  expect(JSON.parse((await $.tool.call({ tool: 'mcp__teachme-anything__submit_course', course } as never)).result as string)).toMatchObject({ ok: true })
  expect(files[`${ROOT}/.teachme/log/${Object.keys(files).find(f => f.includes('/.teachme/log/'))!.split('/').pop()}`]).toMatch(/"req":"php","status":"ok"/)
})

test('lesson 1 waits for the tools the course needs: it is verified on this machine, so it is asked for once they are found', async ($, on) => {
  let installed = false
  world(on, argv => argv[0] === 'minikube' ? (installed ? { exitCode: 0, stdout: 'minikube version: v1.36.0' } : { exitCode: 127, stdout: '', stderr: 'not found' }) : undefined)
  const { prompts, relay } = agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__teachme-anything__start_course', subject: 'Kubernetes' } as never)
  await relay()
  const ui = await page()
  for (const key of ['choose-1', 'choose-2', 'choose-1']) await ui.press({ key })
  const course = {
    format: 'teachme.course/1', id: 'k8s', subject: 'Kubernetes', goal: 'run an app on a cluster', intake: [],
    skills: [{ id: 'pods', title: 'Pods', type: 'concept', prereqs: [], misconceptions: [] }],
    phases: [{ id: 'basics', title: 'Pods', skills: ['pods'], segments: ['basics-1'] }],
    setup: [{ id: 'kube', title: 'A local cluster', adapter: 'minikube', check: ['minikube', 'version'], where: 'local' }, { id: 'verify', title: 'Checked on your machine', adapter: 'verify', where: 'local' }],
  }
  await $.tool.call({ tool: 'mcp__teachme-anything__submit_course', course } as never)
  await relay()
  expect(prompts()).toHaveLength(1)
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toEqual(['Install everything', 'Check again'])
  installed = true
  await ui.press({ key: 'act-setup' })
  await relay()
  expect(prompts()).toEqual([expect.anything(), expect.stringMatching(/Write segment "basics-1"/)])
  expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join(' | ')).toMatch(/✓ A local cluster \| +minikube version: v1\.36\.0/)
  await ui.unmount()
})

test('Docker installed but its engine stopped is not set up: the learner gets Install everything, not lessons that cannot run', async ($, on) => {
  world(on, argv => argv[0] !== 'docker' ? undefined
    : argv[1] === '--version' ? { exitCode: 0, stdout: 'Docker version 29.9.2' }
    : { exitCode: 1, stdout: '', stderr: 'failed to connect to the docker API: is the daemon running?' })
  const { prompts, relay } = agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__teachme-anything__start_course', subject: 'Docker' } as never)
  await relay()
  const ui = await page()
  for (const key of ['choose-1', 'choose-3', 'choose-1']) await ui.press({ key })
  const course = {
    format: 'teachme.course/1', id: 'docker', subject: 'Docker', goal: 'run apps in containers', intake: [],
    skills: [{ id: 'images', title: 'Images', type: 'tool', prereqs: [], misconceptions: [] }],
    phases: [{ id: 'basics', title: 'Images and containers', skills: ['images'], segments: ['basics-1'] }],
    setup: [{ id: 'docker', title: 'Docker, running', adapter: 'docker', where: 'local' }, { id: 'verify', title: 'Checked on your machine', adapter: 'verify', where: 'local' }],
  }
  await $.tool.call({ tool: 'mcp__teachme-anything__submit_course', course } as never)
  await relay()
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toEqual(['Install everything', 'Check again'])
  expect(prompts()).toHaveLength(1)
  await ui.unmount()
})

test('placement in the pane: questions come with the course, are answered by clicks, and lesson 1 is written from the results', async ($, on) => {
  world(on)
  const { prompts, relay } = agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__teachme-anything__start_course', subject: 'Kubernetes' } as never)
  await relay()
  expect(prompts()[0]).toMatch(/Add "placement": 4 or 5 questions/)
  const ui = await page()
  const texts = async () => [...await ui.findAll({ type: 'Text' }), ...await ui.findAll({ type: 'Markdown' })].map(t => t.text).join(' | ')
  const buttons = async () => (await ui.findAll({ type: 'Button' })).map(b => b.text)
  // "I use it, with gaps": the check waits for the course its questions come with
  for (const key of ['choose-1', 'choose-3', 'choose-1']) await ui.press({ key })
  expect(await texts()).toMatch(/Writing your course/)

  const q = (id: string, skill: string, body: string) => ({ id, kind: 'mcq', skill, difficulty: 1, title: id, body, choices: [{ text: 'Containers', why: 'Right.' }, { text: 'Nodes', why: 'Nodes run pods.' }], key: [0] })
  const course = {
    format: 'teachme.course/1', id: 'k8s', subject: 'Kubernetes', goal: 'run an app on a cluster', intake: [],
    skills: [{ id: 'pods', title: 'Pods', type: 'concept', prereqs: [], misconceptions: [] }, { id: 'services', title: 'Services', type: 'concept', prereqs: ['pods'], misconceptions: [] }],
    phases: [{ id: 'basics', title: 'Pods', skills: ['pods', 'services'], segments: ['basics-1'] }],
    setup: [{ id: 'verify', title: 'Checked on your machine', adapter: 'verify', where: 'local' }],
  }
  const submit = async (c: unknown) => JSON.parse((await $.tool.call({ tool: 'mcp__teachme-anything__submit_course', course: c } as never)).result as string)
  expect((await submit({ ...course, placement: [{ ...q('pl1', 'pods', 'What runs in a pod?'), kind: 'concept' }] })).errors.join(' ')).toMatch(/placement pl1: kind "mcq" or "predict"/)
  expect(await submit({ ...course, placement: [q('pl1', 'pods', 'What runs in a pod?'), q('pl2', 'services', 'What does a Service give pods?')] })).toMatchObject({ ok: true })
  expect(prompts()).toHaveLength(1)

  expect(await texts()).toMatch(/Where to start · 1 of 2[\s\S]*What runs in a pod\?/)
  expect(await buttons()).toEqual(['Containers', 'Nodes', "I don't know", 'Skip the check'])
  await ui.press({ key: 'choose-1' })
  await ui.press({ key: 'act-dontknow' })
  expect(await texts()).toMatch(/Your lessons start at \*?\*?Services/)
  await ui.press({ key: 'act-continue' })
  await relay()
  expect(prompts()[1]).toMatch(/Write segment "basics-1"[\s\S]*start at the first skill they missed[\s\S]*Placement check: knew Pods; missed Services\./)
  await ui.unmount()
})

test('a subject with no course: the intake runs while the author writes the course, which is validated first', async ($, on) => {
  const { files } = world(on)
  const { prompts, relay } = agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  const r = await $.tool.call({ tool: 'mcp__teachme-anything__start_course', subject: 'Kubernetes' } as never)
  expect(JSON.parse(r.result as string)).toMatchObject({ ok: true, generating: true })
  await relay()
  expect(prompts()[0]).toMatch(/teach me Kubernetes/)
  await $.tool.call({ tool: 'mcp__teachme-anything__start_course', subject: 'Kubernetes' } as never)
  await relay()
  expect(prompts()).toHaveLength(1)

  const ui = await page()
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toEqual(['My job', 'A project of my own', 'A course or an interview', 'Curiosity'])
  await ui.press({ key: 'choose-1' }); await ui.press({ key: 'choose-2' }); await ui.press({ key: 'choose-1' })
  expect((await ui.find({ type: 'Text', text: /Writing your course/ }))).toBeTruthy()
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toEqual([])

  const submit = async (course: unknown) => JSON.parse((await $.tool.call({ tool: 'mcp__teachme-anything__submit_course', course } as never)).result as string)
  const course = {
    format: 'teachme.course/1', id: 'k8s', subject: 'Kubernetes', goal: 'run an app on a cluster', intake: [],
    skills: [{ id: 'pods', title: 'Pods', type: 'concept', prereqs: [], misconceptions: [] }],
    phases: [{ id: 'basics', title: 'Pods', skills: ['pods'], segments: ['basics-1'] }],
    setup: [{ id: 'verify', title: 'Checked on your machine', adapter: 'verify', where: 'local' }],
  }
  // Any tool may be a setup item, as long as the course says how to find it
  const kube = { id: 'kube', title: 'A local cluster', adapter: 'minikube', where: 'local' }
  expect((await submit({ ...course, setup: [kube] })).errors.join(' ')).toMatch(/adapter must be one of.*"check".*setup must end with the verify/)
  expect(await submit({ ...course, setup: [{ ...kube, check: ['minikube', 'version'] }, ...course.setup] })).toMatchObject({ ok: true, next: expect.stringMatching(/Stop now/) })
  expect(files[`${ROOT}/.teachme/course.json`]).toMatch(/"What do you want it for\?"/)

  // The intake was answered first, so the setup runs and lesson 1 is written for this learner at once
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toEqual(['Continue'])
  await relay()
  expect(prompts()).toHaveLength(2)
  expect(prompts()[1]).toMatch(/Write segment "basics-1"[\s\S]*first lesson. Fit it to their intake answers/)
  expect(prompts()[1]).toMatch(/My job/)
  await ui.press({ key: 'act-continue' })
  expect((await ui.find({ type: 'Text', text: /first lesson is being written/ }))).toBeTruthy()
  const seg = {
    format: 'teachme.script/1', id: 'basics-1', title: 'Pods', skills: ['pods'],
    steps: [{ id: 'k1', kind: 'mcq', skill: 'pods', difficulty: 1, title: 'A pod', body: 'What does a pod run?', choices: [{ text: 'Containers', why: 'Right.' }, { text: 'Clusters', why: 'A cluster runs pods.' }], key: [0] }],
  }
  const submitSeg = async (segment: unknown) => JSON.parse((await $.tool.call({ tool: 'mcp__teachme-anything__submit_segment', segment } as never)).result as string)
  expect((await submitSeg(seg)).errors.join(' ')).toMatch(/skill pods is tested before .* explains it/)
  const intro = { id: 'k0', kind: 'concept', skill: 'pods', difficulty: 1, title: 'Pods', body: 'A pod runs one or more containers together.' }
  // A re-plan may change what comes after this phase, never the phase the learner is in
  const replan = async (phases: unknown) => JSON.parse((await $.tool.call({ tool: 'mcp__teachme-anything__submit_segment', segment: { ...seg, steps: [intro, ...seg.steps] }, phases } as never)).result as string)
  const deploy = { id: 'deploy', title: 'Deployments', skills: ['pods'], segments: ['deploy-1'] }
  expect((await replan([{ ...course.phases[0], title: 'Changed' }, deploy])).errors.join(' ')).toMatch(/phases\[0\] must stay exactly as it is/)
  expect(await replan([...course.phases, deploy])).toMatchObject({ ok: true })
  expect(JSON.parse(files[`${ROOT}/.teachme/course.json`]!).phases.map((p: { id: string }) => p.id)).toEqual(['basics', 'deploy'])
  expect(Object.entries(files).find(([f]) => f.endsWith('/.teachme/metrics.jsonl'))?.[1]).toMatch(/"kind":"segment-rejected","seg":"basics-1","errors":\["[^"]*skill pods is tested before/)
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toEqual(['Start Pods', 'Progress', 'Explore'])
  // The learner sees the new plan on their path
  expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join(' | ')).toMatch(/Pods[\s\S]*Deployments/)
  await ui.unmount()
})

test('an old-version course folder migrates on first open: originals kept, evidence carried, first lesson asked for', async ($, on) => {
  const { files } = world(on)
  const { prompts, relay } = agents($, on)
  const PROGRESS = '# Progress\r\n\r\n## Now\r\n- Review due: `branch-where`\r\n\r\n## Skills\r\n| Skill | State | Evidence | Updated |\r\n|---|---|---|---|\r\n| `branch-create` | Practiced | quiz 2/2 | 2026-10-20 |\r\n| `branch-where` | Learning | | |\r\n'
  files[`${ROOT}/COURSE.md`] = '# Course: Git for teamwork\r\n\r\n## Learner\r\n- Goal: branches at work\r\n'
  files[`${ROOT}/ROADMAP.md`] = '# Roadmap\n\n## Phase 1 — Branches\nSkills: `branch-create`, `branch-where`\n'
  files[`${ROOT}/PROGRESS.md`] = PROGRESS
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  expect(files[`${ROOT}/.teachme/legacy/PROGRESS.md`]).toBe(PROGRESS)
  expect(files[`${ROOT}/.teachme/legacy/COURSE.md`]).toBe(files[`${ROOT}/COURSE.md`])
  expect(JSON.parse(files[`${ROOT}/.teachme/course.json`]!)).toMatchObject({ subject: 'Git for teamwork', goal: 'branches at work' })
  expect(files[`${ROOT}/PROGRESS.md`]).toMatch(/Generated by Teach Me[\s\S]*`branch-create` \| branch create \| practiced/)
  await relay()
  expect(prompts()[0]).toMatch(/Write segment "phase-1-1" for the phase "Branches"/)
  const log = Object.entries(files).find(([f]) => f.includes('/.teachme/log/'))?.[1] ?? ''
  expect(log.trim().split('\n').map(l => JSON.parse(l).type)).toEqual(['course', 'migrated', 'migrated', 'migrated-note', 'stage'])
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  expect(files[`${ROOT}/.teachme/legacy/PROGRESS.md`]).toBe(PROGRESS)
})

function machine(files: Record<string, string>): Run {
  const outs = new Map([...bigo.bigo1.steps, ...python.lists1.steps].flatMap(x => x.code?.run ? [[x.code.run.file, x.code.run.out] as const] : []))
  return (argv, cwd) => {
    if (argv[0] === 'python' && argv[1] === '--version') return { exitCode: 0, stdout: 'Python 3.13.0' }
    if (argv[0] === 'python' && outs.has(argv[1]!)) return { exitCode: 0, stdout: `${outs.get(argv[1]!)}\n` }
    if (argv[0] === 'python' && argv[1] === '-m') {
      const src = files[`${cwd}/stats.py`] ?? ''
      const test = argv.at(-1)!
      const ok = test.endsWith('test_input_unchanged') ? !src.includes('nums.sort(') : test.includes('TopThree') ? src.includes('sorted(nums, reverse=True)[:3]') && !src.includes('nums.sort(') : src.includes('seen')
      return { exitCode: ok ? 0 : 1, stdout: '', stderr: ok ? 'OK' : 'FAIL: test\nAssertionError: Lists differ' }
    }
    return undefined
  }
}

test('a whole Big-O lesson and a Python code task in the terminal pane, buttons only', async ($, on) => {
  const w: ReturnType<typeof world> = world(on, (argv, cwd) => machine(w.files)(argv, cwd))
  const press = async (ui: Page, ...keys: string[]) => { for (const key of keys) await ui.press({ key }) }
  const title = async (ui: Page) => {
    const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
    return texts[texts.indexOf('▎') + 1]
  }

  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, w.files, bigo)
  let ui = await page()
  await press(ui, 'choose-1', 'choose-1', 'choose-1')
  expect((await ui.findAll({ type: 'Text' })).map(t => t.text)).toContain('✓ Examples checked on your machine')
  await press(ui, 'act-continue', 'act-start')
  expect(await title(ui)).toBe('Big-O counts growth')
  await press(ui, 'act-next', 'act-frame-next', 'act-frame-next')
  expect((await ui.findAll({ type: 'Text' })).map(t => t.text)).toContain('Frame 3 of 6')
  await press(ui, 'act-next', 'choose-1', 'act-next')
  await press(ui, 'choose-1', 'choose-3', 'choose-6', 'choose-8')
  expect((await ui.findAll({ type: 'Text' })).map(t => t.text)).toContain('✓ Right, all of it.')
  await press(ui, 'act-next', 'choose-2', 'act-next')
  expect(await title(ui)).toBe('From 1024')
  await press(ui, 'choose-1', 'act-next', 'act-next')
  await press(ui, 'choose-2', 'choose-4', 'choose-6', 'choose-3', 'choose-1', 'choose-5', 'act-next', 'choose-2', 'act-next', 'choose-1', 'act-next')
  expect((await ui.findAll({ type: 'Text' })).map(t => t.text)).toContain('Today')
  await press(ui, 'act-progress')
  const shown = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  expect(shown).toContain('Your progress')
  expect(shown).toEqual(expect.arrayContaining(['right', 'right first try', 'answers']))
  expect(shown.find(t => /^\d+%$/.test(t))).toBeDefined()
  expect(ui.screen()?.chart?.points.length).toBeGreaterThan(1)
  expect(shown).toEqual(expect.arrayContaining(['Strengths', 'To work on', 'Skills']))
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toContain('Back to Today')
  await press(ui, 'act-back')
  expect((await ui.findAll({ type: 'Text' })).map(t => t.text)).toContain('Today')
  const tool = await $.tool.call({ tool: 'mcp__teachme-anything__progress' } as never)
  expect(JSON.stringify(tool)).toMatch(/answers · \d+% right/)
  await ui.unmount()
  const progress = w.files[`${ROOT}/PROGRESS.md`]!
  expect(progress).toMatch(/## Your answers\n\n\d+ answers/)
  expect(progress).toMatch(/`growth-order` \| Which grows faster \| demonstrated/)
  expect(progress).toMatch(/halving n until 1/)
})

const reading = {
  format: 'teachme.read/1', id: 'rust-ownership', topic: 'Rust ownership', related: ['Borrowing', 'Lifetimes', 'Smart pointers'],
  sections: [
    { title: 'One owner', body: 'Every value has exactly **one owner**.', sources: [{ title: 'The Rust Book: ownership', url: 'https://doc.rust-lang.org/book/ch04-01-what-is-ownership.html' }] },
    { title: 'Moves', body: 'Assigning a `String` **moves** it.', code: { lang: 'python', source: 'print("moved")', run: { file: 'moves.py', argv: ['python', 'moves.py'], out: 'moved' } }, sources: [{ title: 'Move semantics', url: 'https://doc.rust-lang.org/book/ch04-01-what-is-ownership.html#variables-and-data-interacting-with-move' }] },
    { title: 'Drop', body: 'A value is **dropped** when its owner goes out of scope.', sources: [{ title: 'Drop', url: 'https://doc.rust-lang.org/std/ops/trait.Drop.html' }] },
  ],
}

test('Explore with no course: open a topic, the reading is checked before it is shown, then read it freely, nothing graded', async ($, on) => {
  const { files, net, calls } = world(on, argv => argv[0] === 'python' && argv[1] === 'moves.py' ? { exitCode: 0, stdout: 'moved\n' } : undefined)
  const { prompts, relay, end } = agents($, on)
  const toasts: string[] = []
  on('ui.toast', (_, e) => { toasts.push((e as { text: string }).text); return { value: undefined } })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  const ui = await page()
  const texts = async () => (await Promise.all(['Text', 'Markdown', 'Code'].map(type => ui.findAll({ type } as never)))).flat().map(t => (t as { text?: string }).text).join(' | ')
  const buttons = async () => (await ui.findAll({ type: 'Button' })).map(b => b.text)

  expect(JSON.parse((await $.tool.call({ tool: 'mcp__teachme-anything__explore', topic: 'Rust ownership' } as never)).result as string)).toMatchObject({ ok: true })
  await relay()
  expect(prompts()[0]).toMatch(/reading on "Rust ownership"[\s\S]*No questions, no tasks[\s\S]*Sources: every section[\s\S]*no course here/)
  expect(await texts()).toMatch(/Rust ownership[\s\S]*Writing a detailed reading/)

  const submit = async (r: unknown) => JSON.parse((await $.tool.call({ tool: 'mcp__teachme-anything__submit_reading', reading: r } as never)).result as string)
  const [one, two, three] = reading.sections
  expect((await submit({ ...reading, sections: [{ ...one, sources: [] }, two, three] })).errors.join(' ')).toMatch(/sections\[0\]: name at least one source/)
  expect((await submit({ ...reading, sections: [one, { ...two, code: { ...two!.code, run: { ...two!.code!.run, out: 'copied' } } }, three] })).errors.join(' ')).toMatch(/section 2: the example prints "moved", the step says "copied"/)
  net.fetch = url => url.includes('trait.Drop') ? { status: 404 } : { status: 200 }
  expect((await submit(reading)).errors.join(' ')).toMatch(/source https:\/\/doc.rust-lang.org\/std\/ops\/trait.Drop.html answers "not found"/)
  net.fetch = () => ({ status: 200 })
  expect(await submit(reading)).toMatchObject({ ok: true, id: 'rust-ownership' })
  expect(files[`${ROOT}/.teachme/read/rust-ownership.json`]).toContain('"teachme.read/1"')

  // Read in any order: next, contents, a section by number, back, deeper
  expect(await texts()).toMatch(/Section 1 of 3[\s\S]*One owner[\s\S]*The Rust Book: ownership/)
  expect(await buttons()).toEqual(['Next section', 'Contents', 'Go deeper', 'Other topics', 'Close'])
  await ui.press({ key: 'act-next' })
  expect(await texts()).toMatch(/Section 2 of 3[\s\S]*Moves[\s\S]*moved/)
  await ui.press({ key: 'act-contents' })
  expect(await buttons()).toEqual(['✓ One owner', '▸ ✓ Moves (here)', 'Drop', 'Back to the reading'])
  await ui.press({ key: 'choose-3' })
  expect(await texts()).toMatch(/Section 3 of 3[\s\S]*Drop[\s\S]*To explore next: Borrowing · Lifetimes · Smart pointers/)
  expect(await buttons()).toEqual(['Other topics', 'Previous', 'Contents', 'Go deeper', 'Close'])
  await ui.press({ key: 'act-deeper' })
  await relay()
  expect(prompts()[1]).toMatch(/goes deeper into "Drop", a section of the reading "Rust ownership"/)

  // Closing leaves the deeper reading being written; a toast says when it is ready, and the list shows both
  await ui.press({ key: 'act-back' })
  expect(await texts()).toMatch(/say "teach me <subject>"/i)
  expect(await submit({ ...reading, id: 'rust-drop', topic: 'Rust ownership: Drop' })).toMatchObject({ ok: true })
  expect(toasts).toEqual([expect.stringMatching(/"Rust ownership: Drop" is ready in Explore/)])
  await $.tool.call({ tool: 'mcp__teachme-anything__explore' } as never)
  expect(await buttons()).toEqual(['Rust ownership · 3 of 3 read', 'Rust ownership: Drop · 0 of 3 read', 'Borrowing', 'Lifetimes', 'Smart pointers', 'Close'])
  // A reading opened again starts where it was left, not at its first section
  await ui.press({ key: 'choose-1' })
  expect(await texts()).toMatch(/Section 3 of 3[\s\S]*Drop/)
  await ui.press({ key: 'act-home' })

  // A reading whose author gives up says so, and the learner can ask again
  await ui.press({ key: 'choose-4' })
  await relay()
  await end('a3', 'I could not find sources.')
  expect(await texts()).toMatch(/The reading on "Lifetimes" did not work this time/)

  const log = Object.entries(files).find(([f]) => f.includes('/.teachme/log/'))?.[1] ?? ''
  expect(log.trim().split('\n').map(l => JSON.parse(l)).map(e => `${e.type}:${e.reading}:${e.section}`)).toEqual(['read:rust-ownership:0', 'read:rust-ownership:1', 'read:rust-ownership:2', 'read:rust-ownership:2'])
  expect(calls.model).toBe(0)
  // No course here: no position file either
  expect(Object.keys(files).some(f => f.endsWith('/position.md'))).toBe(false)
  await ui.unmount()
})

test('Explore lists the readings kept in .teachme/read/, and skips one that is broken or invalid', async ($, on) => {
  const { files } = world(on)
  files[`${ROOT}/.teachme/read/rust-ownership.json`] = JSON.stringify(reading)
  files[`${ROOT}/.teachme/read/broken.json`] = '{"format": "teachme.read/1", "id": "bro'
  files[`${ROOT}/.teachme/read/no-sources.json`] = JSON.stringify({ ...reading, id: 'no-sources', topic: 'No sources', sections: reading.sections.map(x => ({ ...x, sources: [] })) })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__teachme-anything__explore' } as never)
  const ui = await page()
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toEqual(['Rust ownership · 0 of 3 read', 'Borrowing', 'Lifetimes', 'Smart pointers', 'Close'])
  // A reading kept here opens at once, with no author and no model
  await ui.press({ key: 'choose-1' })
  expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join(' | ')).toMatch(/Section 1 of 3/)
  await ui.unmount()
})

test('Explore from a lesson opens on the step\'s skill, and Close returns to the same step', async ($, on) => {
  const w: ReturnType<typeof world> = world(on, (argv, cwd) => machine(w.files)(argv, cwd))
  const { prompts, relay } = agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, w.files, python)
  const ui = await page()
  for (const key of ['choose-1', 'choose-1', 'choose-1', 'act-continue', 'act-start']) await ui.press({ key })
  const title = async () => (await ui.findAll({ type: 'Text' })).map(t => t.text).join(' | ')
  expect(await title()).toMatch(/A list, by position/)
  await ui.press({ key: 'act-explore' })
  await relay()
  expect(prompts()).toEqual([expect.stringMatching(/reading on "Lists, indexes and slices"[\s\S]*Pitch it to this learner/)])
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toContain('Back to the lesson')
  await ui.press({ key: 'act-back' })
  expect(await title()).toMatch(/A list, by position/)
  await ui.unmount()
})

test('a Python code task in the terminal pane: where to work, a mistake caught, then solved', async ($, on) => {
  const w: ReturnType<typeof world> = world(on, (argv, cwd) => machine(w.files)(argv, cwd))
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, w.files, python)
  const ui = await page()
  for (const key of ['choose-1', 'choose-1', 'choose-1']) await ui.press({ key })
  expect((await ui.findAll({ type: 'Text' })).map(t => t.text)).toContain('✓ Examples and exercises checked on your machine')
  for (const key of ['act-continue', 'act-start', 'act-next', 'choose-1', 'act-next', 'choose-2', 'act-next', 'act-next', 'choose-2', 'choose-4', 'choose-5', 'choose-3', 'choose-1', 'act-next', 'choose-1', 'act-next']) await ui.press({ key })
  const texts = async () => (await ui.findAll({ type: 'Text' })).map(t => t.text)
  expect(await texts()).toEqual(expect.arrayContaining(['Your turn: top three', 'Practice folder: practice/python-lists/stats.py']))
  const stats = `${ROOT}/practice/python-lists/stats.py`
  w.files[stats] = 'def top_three(nums):\n    nums.sort(reverse=True)\n    return nums[:3]\n'
  await ui.press({ key: 'act-check' })
  expect((await texts()).join(' ')).toMatch(/sorts nums itself/)
  w.files[stats] = 'def top_three(nums):\n    return sorted(nums, reverse=True)[:3]\n'
  await ui.press({ key: 'act-check' })
  expect(await texts()).toContain('✓ Done. That is the result the task asked for.')
  await ui.unmount()
})

test('build with me: pick a suggested project, it is planned into the course, and milestone 1 starts with the system part written', async ($, on) => {
  const todo = `${ROOT}/practice/todo`
  const w: ReturnType<typeof world> = world(on, (argv, cwd) =>
    argv.join(' ') === 'python -m unittest' ? { exitCode: (w.files[`${cwd}/todo.py`] ?? '').includes('items.append') ? 0 : 1, stdout: '' } : machine(w.files)(argv, cwd))
  const { prompts, relay } = agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, w.files, bigo)
  const ui = await page()
  for (const key of ['choose-1', 'choose-1', 'choose-1', 'act-continue']) await ui.press({ key })

  const suggestions = [{ title: 'Todo CLI', pitch: 'a todo list that stays fast as it grows' }, { title: 'Search', pitch: 'binary search over your notes' }]
  await $.tool.call({ tool: 'mcp__teachme-anything__build_with_me', suggestions } as never)
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toEqual(['Todo CLI: a todo list that stays fast as it grows', 'Search: binary search over your notes', 'Not now'])
  await ui.press({ key: 'choose-1' })
  await relay()
  expect(prompts().at(-1)).toMatch(/"Todo CLI"[\s\S]*submit_project/)
  expect(await ui.find({ type: 'Text', text: /Planning the milestones/ })).toBeTruthy()

  const submit = async (phase: unknown, segment: unknown) => JSON.parse((await $.tool.call({ tool: 'mcp__teachme-anything__submit_project', phase, segment } as never)).result as string)
  const phase = { id: 'todo', title: 'Todo CLI', brief: 'A todo list on the command line', project: 'practice/todo', skills: ['count-steps'], segments: ['todo-1', 'todo-2'] }
  const task = { id: 't2', kind: 'code', skill: 'count-steps', difficulty: 1, title: 'Write add()', body: '**Goal:** add() keeps the item.\n\n1. Open todo.py.\n2. Make add() keep the item.\n3. Run the tests.\n\n**Done when:** the tests pass.', open: 'todo.py',
    check: { probes: [{ id: 'tests', argv: ['python', '-m', 'unittest'], expect: { exitCode: 0 } }], reference: [['@write', 'todo.py', 'items = []\ndef add(x):\n    items.append(x)\n']] } }
  const m1 = {
    format: 'teachme.script/1', id: 'todo-1', title: 'Add an item', skills: ['count-steps'],
    practice: { adapter: 'python', dir: 'practice/todo', scaffold: [['@write', 'todo.py', 'items = []\ndef add(x):\n    pass\n']], adds: [['@write', 'test_todo.py', 'import todo\n']] },
    steps: [{ id: 't1', kind: 'concept', skill: 'count-steps', difficulty: 1, title: 'A list in memory', body: 'add() appends to items.' }, task],
  }
  expect((await submit(phase, m1)).errors.join(' ')).toMatch(/uses an earlier skill|tested before/)
  expect((await submit(phase, { ...m1, practice: { ...m1.practice, adds: [['@write', 'todo.py', 'x']] }, steps: [m1.steps[0], { ...task, uses: ['growth-order'] }] })).errors.join(' ')).toMatch(/adds writes todo.py, a file the learner writes/)
  expect(await submit(phase, { ...m1, steps: [m1.steps[0], { ...task, uses: ['growth-order'] }] })).toMatchObject({ ok: true, id: 'todo' })

  for (let i = 0; i < 50 && !Object.keys(w.files).some(k => k.includes('/.teachme/log/') && w.files[k]!.includes('"added"')); i++) await w.clock.advance(10)
  const course = JSON.parse(w.files[`${ROOT}/.teachme/course.json`]!)
  expect(course.phases.map((p: { id: string }) => p.id)).toEqual(['todo', 'basics'])
  expect(w.files[`${todo}/todo.py`]).toContain('pass')
  expect(w.files[`${todo}/test_todo.py`]).toBe('import todo\n')
  expect(await ui.find({ type: 'Text', text: 'A list in memory' })).toBeTruthy()
  expect(w.files[`${ROOT}/.teachme/log`] ?? Object.entries(w.files).find(([k]) => k.includes('/.teachme/log/'))?.[1]).toMatch(/"type":"added","seg":"todo-1"/)
  await ui.unmount()
})

// Bug reports, replayed: each test failed before its fix.

test('#14 Ask sends the step to the agent, and its explanation shows under the step; a question of their own goes too', async ($, on) => {
  const w: ReturnType<typeof world> = world(on, (argv, cwd) => machine(w.files)(argv, cwd))
  const sent: string[] = []
  on('prompt.submit', (_, e) => { sent.push(e.text ?? ''); return { text: e.text ?? '' } })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, w.files, bigo)
  const ui = await page()
  for (const key of ['choose-1', 'choose-1', 'choose-1', 'act-continue', 'act-start']) await ui.press({ key })
  const texts = async () => [...await ui.findAll({ type: 'Text' }), ...await ui.findAll({ type: 'Markdown' })].map(t => t.text).join(' | ')

  await ui.press({ key: 'act-ask' })
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatch(/Explain the idea behind the Teach Me step "Big-O counts growth"[\s\S]*<tchm>\S*\.teachme\/position\.md<\/tchm>/)
  expect(sent[0]!.match(/<tchm>/g)).toHaveLength(1)
  // the chat gets a pointer; the step itself is in the file
  expect(Object.entries(w.files).find(([k]) => k.endsWith('.teachme/position.md'))?.[1]).toMatch(/At: .*Big-O counts growth/)
  expect(await texts()).toMatch(/Explaining this step…/)
  // The agent's turn: its prompt is the one sent, framed by the engine
  await $.turn.start({ text: `The teachme-anything plugin sent a message:\n${sent[0]}`, turnId: 'q1' } as never)
  await $.turn.complete({ answer: 'Big-O asks how the work grows as the input grows.', durationMs: 1, isAborted: false, turnId: 'q1', reason: 'answer' })
  expect(await texts()).toMatch(/Big-O asks how the work grows as the input grows\./)

  await (await page()).input('why not count seconds?')
  expect(sent[1]).toMatch(/About the Teach Me step "Big-O counts growth": why not count seconds\?/)
  expect(await texts()).toMatch(/Answering "why not count seconds\?"…/)
  await ui.press({ key: 'act-back' })
  expect(await texts()).not.toMatch(/Answering|Explaining|Ask in the chat/)
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toContain('Ask')
  await ui.unmount()
})

// #lost-exam: a learner's answers vanished when they asked in the chat, and after a restart in the check before the next lesson
const TO_TRACE = ['choose-1', 'choose-1', 'choose-1', 'act-continue', 'act-start', 'act-next', 'act-frame-next', 'act-frame-next', 'act-next', 'choose-1', 'act-next']
type Drawn = { findAll(q: { type: 'Text' | 'Markdown' | 'Button' }): Promise<readonly { text?: string }[]> }
const keys = async (ui: Drawn) => (await ui.findAll({ type: 'Button' })).map(b => (b as unknown as { key: string }).key)
const shown = async (ui: Drawn) => [...await ui.findAll({ type: 'Text' }), ...await ui.findAll({ type: 'Markdown' }), ...await ui.findAll({ type: 'Button' })].map(t => t.text).join(' | ')

test('#lost-exam a question in the chat keeps the half-filled answer on screen, still answerable', async ($, on) => {
  const w: ReturnType<typeof world> = world(on, (argv, cwd) => machine(w.files)(argv, cwd))
  on('prompt.submit', (_, e) => ({ text: e.text ?? '' }))
  agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, w.files, bigo)
  const ui = await page()
  for (const key of [...TO_TRACE, 'choose-1']) await ui.press({ key })
  await $.prompt.submit({ text: 'why does the inner loop count?' } as never)
  expect(await shown(ui)).toMatch(/Trace a loop in a loop[\s\S]*2\s+▸\?[\s\S]*Ask in the chat/)
  expect(await keys(ui)).toEqual(expect.arrayContaining(['choose-3', 'act-undo', 'act-back']))
  for (const key of ['choose-3', 'choose-6', 'choose-8']) await ui.press({ key })
  expect(await shown(ui)).toMatch(/Right, all of it\./)
  expect(await shown(ui)).not.toMatch(/Ask in the chat/)
  // The place line opens the path; Continue there comes back to the same answered step
  await ui.press({ key: 'act-curriculum' })
  expect(await shown(ui)).toMatch(/Your path to:/)
  await ui.press({ key: 'act-start' })
  expect(await shown(ui)).toMatch(/Trace a loop in a loop[\s\S]*Right, all of it\./)
  await ui.unmount()
})

test('#lost-exam a restart in the check before the next lesson resumes it, answer kept, then goes on', async ($, on) => {
  const w: ReturnType<typeof world> = world(on, (argv, cwd) => machine(w.files)(argv, cwd))
  agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, w.files, bigo)
  let ui = await page()
  for (const key of [...TO_TRACE, 'choose-2', 'choose-3', 'choose-6', 'choose-8']) await ui.press({ key })
  // A learner who answers what is shown, wrong where there is a choice, until the check before the next lesson
  for (let i = 0; i < 30 && !/Before you move on/.test(await shown(ui)); i++) {
    const k = await keys(ui)
    await ui.press({ key: k.includes('act-next') ? 'act-next' : k.find(x => x.startsWith('choose-'))! })
  }
  expect(await shown(ui)).toMatch(/Before you move on · 1 of 1/)
  await ui.press({ key: 'choose-2' })
  const check = await shown(ui)
  await ui.unmount()

  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  ui = await page()
  expect(await shown(ui)).toMatch(/You stopped at: \*\*Before you move on\*\* · 1 of 1/)
  await ui.press({ key: 'act-continue' })
  expect(await shown(ui)).toBe(check)
  await ui.press({ key: 'act-next' })
  expect(await shown(ui)).toMatch(/Today/)
  await ui.unmount()
})

test('Previous in the pane: earlier steps read-only, then Back to the half-answered trace, nothing lost', async ($, on) => {
  const w: ReturnType<typeof world> = world(on, (argv, cwd) => machine(w.files)(argv, cwd))
  agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, w.files, bigo)
  const ui = await page()
  for (const key of [...TO_TRACE, 'choose-1']) await ui.press({ key })
  const before = await shown(ui)
  await ui.press({ key: 'act-prev' })
  expect(await shown(ui)).toMatch(/Counting steps · 3 of 8 · looking back[\s\S]*The worst case/)
  expect(await keys(ui)).toEqual(expect.arrayContaining(['act-back', 'act-prev']))
  expect(await keys(ui)).not.toContain('act-peek-next')
  expect((await keys(ui)).filter(k => k.startsWith('choose-'))).toEqual([])
  await ui.press({ key: 'act-prev' })
  expect(await shown(ui)).toMatch(/2 of 8 · looking back[\s\S]*Linear search, step by step/)
  await ui.press({ key: 'act-peek-next' })
  expect(await shown(ui)).toMatch(/3 of 8 · looking back/)
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toContain('Back to Trace a loop in a loop')
  await ui.press({ key: 'act-back' })
  expect(await shown(ui)).toBe(before)
  await ui.unmount()
})

test('every reading studied stays reachable: all of them in Explore and on their own Readings page, none on the path', async ($, on) => {
  const w: ReturnType<typeof world> = world(on, (argv, cwd) => machine(w.files)(argv, cwd))
  agents($, on)
  for (let i = 0; i < 10; i++) w.files[`${ROOT}/.teachme/read/topic-${i}.json`] = JSON.stringify({ ...reading, id: `topic-${i}`, topic: `Topic ${i}`, sections: reading.sections.map(x => ({ ...x, code: undefined })) })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, w.files, bigo)
  const ui = await page()
  for (const key of ['choose-1', 'choose-1', 'choose-1', 'act-continue']) await ui.press({ key })
  const texts = async () => (await ui.findAll({ type: 'Button' })).map(b => b.text)
  expect((await texts()).filter(t => /^Topic \d$/.test(t))).toHaveLength(0)
  expect(await texts()).toContain('Readings · 10')
  await ui.press({ key: 'act-explore' })
  expect((await texts()).filter(t => /^Topic \d · 0 of 3 read$/.test(t))).toHaveLength(10)
  await ui.press({ key: 'act-back' })
  await ui.press({ key: 'act-readings' })
  expect(await shown(ui)).toMatch(/Your readings[\s\S]*Not graded/)
  expect((await texts()).filter(t => /^Topic \d$/.test(t))).toHaveLength(10)
  await ui.press({ key: 'act-back' })
  expect(await shown(ui)).toMatch(/Your path to:/)
  await ui.press({ key: 'act-readings' })
  await ui.press({ key: 'line-read:topic-7' })
  expect(await shown(ui)).toMatch(/Section 1 of 3[\s\S]*Topic 7/)
  expect(await texts()).toContain('Back to your path')
  await ui.press({ key: 'act-back' })
  expect(await shown(ui)).toMatch(/Your path to:/)
  expect(await shown(ui)).not.toMatch(/Your readings/)
  await ui.unmount()
})

test('#13 the author of the next lesson, asked for by a press, starts from a relay\'s end, so its submit_segment is answered', async ($, on) => {
  // In Claude Code an agent spawned outside a hook runs under the plugin's own origin, and the engine then skips the
  // plugin's tool.call hooks for that agent's calls. The kit does not model origins, so this holds the plugin to the
  // remedy: no agent starts until a relay agent ended, and the author's calls from its own loop are answered.
  const { files } = world(on)
  const { prompts, relays, relay, end } = agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__teachme-anything__start_course', subject: 'Kubernetes' } as never)
  expect([prompts(), relays]).toEqual([[], ['r1']])
  await relay()
  expect(prompts()[0]).toMatch(/teach me Kubernetes/)
  const call = async (tool: string, input: object, agentId: string) =>
    JSON.parse((await $.tool.call({ tool: `mcp__teachme-anything__${tool}`, ...input, agentId } as never)).result as string)
  const course = {
    format: 'teachme.course/1', id: 'k8s', subject: 'Kubernetes', goal: 'run an app on a cluster', intake: [],
    skills: [{ id: 'pods', title: 'Pods', type: 'concept', prereqs: [], misconceptions: [] }],
    phases: [{ id: 'basics', title: 'Pods', skills: ['pods'], segments: ['basics-1', 'basics-2'] }],
    setup: [{ id: 'verify', title: 'Checked on your machine', adapter: 'verify', where: 'local' }],
  }
  const lesson = (id: string, title: string, uses?: string[]) => ({
    format: 'teachme.script/1', id, title, skills: ['pods'],
    steps: [
      { id: `${id}-a`, kind: 'concept', skill: 'pods', difficulty: 1, title, body: 'A pod runs one or more containers together.' },
      { id: `${id}-b`, kind: 'mcq', skill: 'pods', difficulty: 1, title: 'A pod', body: 'What does a pod run?', choices: [{ text: 'Containers', why: 'Right.' }, { text: 'Clusters', why: 'A cluster runs pods.' }], key: [0], ...(uses ? { uses } : {}) },
    ],
  })
  expect(await call('submit_course', { course }, 'a1')).toMatchObject({ ok: true })
  expect(await call('submit_segment', { segment: lesson('basics-1', 'Pods') }, 'a1')).toMatchObject({ ok: true })
  await end('a1')

  const ui = await page()
  for (const key of ['choose-1', 'choose-2', 'choose-1', 'act-continue', 'act-start']) await ui.press({ key })
  expect([prompts().length, relays]).toEqual([1, ['r2']])
  await relay()
  expect(prompts()[1]).toMatch(/Write segment "basics-2"/)
  expect(await call('submit_segment', { segment: lesson('basics-2', 'Pods again', ['pods']) }, 'a2')).toEqual({ ok: true, id: 'basics-2' })
  await end('a2', 'Submitted basics-2.')
  expect(files[`${ROOT}/.teachme/scripts/basics-2.json`]).toContain('Pods again')
  expect(Object.entries(files).find(([f]) => f.endsWith('/.teachme/metrics.jsonl'))?.[1]).not.toMatch(/prepare-failed/)
  await ui.unmount()
})

test('the last lesson done, More lessons plans new phases after it and writes their first lesson', async ($, on) => {
  const { files } = world(on)
  const { prompts, relays, relay, end } = agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__teachme-anything__start_course', subject: 'Kubernetes' } as never)
  await relay()
  const call = async (tool: string, input: object, agentId: string) =>
    JSON.parse((await $.tool.call({ tool: `mcp__teachme-anything__${tool}`, ...input, agentId } as never)).result as string)
  const skill = (id: string, title: string) => ({ id, title, type: 'concept', prereqs: [], misconceptions: [] })
  const course = {
    format: 'teachme.course/1', id: 'k8s', subject: 'Kubernetes', goal: 'run an app on a cluster', intake: [],
    skills: [skill('pods', 'Pods'), skill('services', 'Services')],
    phases: [{ id: 'basics', title: 'Pods', skills: ['pods', 'services'], segments: ['basics-1'] }],
    setup: [{ id: 'verify', title: 'Checked on your machine', adapter: 'verify', where: 'local' }],
  }
  const lesson = (id: string, k: string, uses?: string[]) => ({
    format: 'teachme.script/1', id, title: `About ${k}`, skills: [k],
    steps: [
      { id: `${id}-a`, kind: 'concept', skill: k, difficulty: 1, title: `About ${k}`, body: `A ${k} thing runs containers.` },
      { id: `${id}-b`, kind: 'mcq', skill: k, difficulty: 1, title: 'Which', body: 'What does it run?', choices: [{ text: 'Containers', why: 'Right.' }, { text: 'Clusters', why: 'No.' }], key: [0], ...(uses ? { uses } : {}) },
    ],
  })
  expect(await call('submit_course', { course: { ...course, phases: [{ ...course.phases[0], skills: ['pods', 'services', 'nope'] }] } }, 'a1')).toMatchObject({ ok: false })
  expect(await call('submit_course', { course }, 'a1')).toMatchObject({ ok: true })
  expect((await call('submit_segment', { segment: lesson('basics-1', 'pods') }, 'a1')).errors.join(' ')).toMatch(/skill services is not taught/)
  const services = { id: 'services', title: 'Services', skills: ['services'], segments: ['services-1'] }
  expect(await call('submit_segment', { segment: lesson('basics-1', 'pods'), phases: [course.phases[0], services] }, 'a1')).toMatchObject({ ok: true })
  await end('a1')

  const ui = await page()
  for (const key of ['choose-1', 'choose-2', 'choose-1', 'act-continue', 'act-start', 'act-next', 'choose-1', 'act-next']) await ui.press({ key })
  await relay()
  expect(prompts().at(-1)).toMatch(/Write segment "services-1"/)
  expect(await call('submit_segment', { segment: lesson('services-1', 'services', ['pods']) }, 'a2')).toEqual({ ok: true, id: 'services-1' })
  await end('a2')
  for (const key of ['act-start', 'act-next', 'choose-1', 'act-next']) await ui.press({ key })
  expect(await shown(ui)).toMatch(/You finished every lesson planned so far/)
  const before = relays.length
  await ui.press({ key: 'act-extend' })
  expect(relays.length).toBe(before + 1)
  await relay()
  expect(prompts().at(-1)).toMatch(/finished every lesson of their course[\s\S]*Every course skill has been taught/)
  expect(await shown(ui)).toMatch(/being written and checked/)
  const more = { id: 'deploy', title: 'Deployments', skills: ['deploys'], segments: ['deploy-1'] }
  const phases = JSON.parse(files[`${ROOT}/.teachme/course.json`]!).phases
  expect(await call('submit_segment', { segment: lesson('deploy-1', 'deploys', ['pods']), newSkills: [skill('deploys', 'Deployments')], phases: [...phases, more] }, 'a3')).toEqual({ ok: true, id: 'deploy-1' })
  await end('a3')
  expect(await shown(ui)).toMatch(/Your next lesson is ready/)
  await ui.press({ key: 'act-start' })
  expect(await shown(ui)).toMatch(/About deploys/)
  await ui.unmount()
})

test('#18 an author that ends without submitting records why in the metrics', async ($, on) => {
  const { files } = world(on)
  const { prompts, relays, relay, end } = agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__teachme-anything__start_course', subject: 'Kubernetes' } as never)
  expect([prompts(), relays]).toEqual([[], ['r1']])
  await relay()
  expect(prompts()[0]).toMatch(/teach me Kubernetes/)
  const call = async (tool: string, input: object, agentId: string) =>
    JSON.parse((await $.tool.call({ tool: `mcp__teachme-anything__${tool}`, ...input, agentId } as never)).result as string)
  const course = {
    format: 'teachme.course/1', id: 'k8s', subject: 'Kubernetes', goal: 'run an app on a cluster', intake: [],
    skills: [{ id: 'pods', title: 'Pods', type: 'concept', prereqs: [], misconceptions: [] }],
    phases: [{ id: 'basics', title: 'Pods', skills: ['pods'], segments: ['basics-1', 'basics-2'] }],
    setup: [{ id: 'verify', title: 'Checked on your machine', adapter: 'verify', where: 'local' }],
  }
  const lesson = (id: string, title: string, uses?: string[]) => ({
    format: 'teachme.script/1', id, title, skills: ['pods'],
    steps: [
      { id: `${id}-a`, kind: 'concept', skill: 'pods', difficulty: 1, title, body: 'A pod runs one or more containers together.' },
      { id: `${id}-b`, kind: 'mcq', skill: 'pods', difficulty: 1, title: 'A pod', body: 'What does a pod run?', choices: [{ text: 'Containers', why: 'Right.' }, { text: 'Clusters', why: 'A cluster runs pods.' }], key: [0], ...(uses ? { uses } : {}) },
    ],
  })
  expect(await call('submit_course', { course }, 'a1')).toMatchObject({ ok: true })
  expect(await call('submit_segment', { segment: lesson('basics-1', 'Pods') }, 'a1')).toMatchObject({ ok: true })
  await end('a1')

  const ui = await page()
  for (const key of ['choose-1', 'choose-2', 'choose-1', 'act-continue', 'act-start']) await ui.press({ key })
  expect([prompts().length, relays]).toEqual([1, ['r2']])
  await relay()
  expect(prompts()[1]).toMatch(/Write segment "basics-2"/)
  await end('a2', 'cargo check failed: E0308 mismatched types\nI give up.')
  const metrics = Object.entries(files).find(([f]) => f.endsWith('/.teachme/metrics.jsonl'))?.[1] ?? ''
  expect(metrics).toMatch(/"kind":"prepare-failed","seg":"basics-2","reason":"the author stopped without submitting it, saying: cargo check failed: E0308 mismatched types"/)
  await ui.unmount()
})

test('#6 a tool installed by hand during setup is found by Check again, even with no install plan (Linux)', async ($, on) => {
  let installed = false
  const w: ReturnType<typeof world> = world(on, (argv, cwd) => {
    if (/^python3?$/.test(argv[0]!) && argv[1] === '--version') return installed ? { exitCode: 0, stdout: 'Python 3.13.0' } : { exitCode: 127, stdout: '', stderr: 'not found' }
    return machine(w.files)(argv, cwd)
  }, 'linux')
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, w.files, python)
  const ui = await page()
  const texts = async () => (await ui.findAll({ type: 'Text' })).map(t => t.text).join(' | ')
  for (const key of ['choose-1', 'choose-1', 'choose-1']) await ui.press({ key })
  expect(await texts()).toMatch(/Python 3 \| +Not on this machine yet/)
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toEqual(['Install everything', 'Check again'])
  installed = true
  await ui.press({ key: 'act-setup' })
  expect(await texts()).toMatch(/✓ Examples and exercises checked on your machine/)
  await ui.unmount()
})

test('only a running doctor agent may repair .teachme/, and never the learner\'s history', async ($, on) => {
  world(on)
  const live: { id: string; type: string; status: string }[] = [
    { id: 'a1', type: 'teachme-anything:doctor', status: 'running' },
    { id: 'a2', type: 'teachme-anything:author', status: 'running' },
  ]
  on('agent.list', () => ({ value: live }) as never)
  on('tool.call', () => ({ result: 'ran' }))
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  const write = async (agentId: string | undefined, file_path: string) =>
    (await $.tool.call({ tool: 'Write', file_path, content: '{}', ...(agentId ? { agentId } : {}) } as never) as { deny?: string }).deny
  const bash = async (agentId: string, command: string) => (await $.tool.call({ tool: 'Bash', command, agentId } as never) as { deny?: string }).deny
  expect(await write('a1', `${ROOT}/.teachme/scripts/types-1.json`)).toBeUndefined()
  expect(await bash('a1', 'mv .teachme/scripts/types-1.json .teachme/doctor-backup/')).toBeUndefined()
  expect(await write('a1', `${ROOT}/.teachme/log/d1.jsonl`)).toMatch(/learner's history/)
  expect(await bash('a1', 'echo x >> .teachme/metrics.jsonl')).toMatch(/learner's history/)
  expect(await write('a2', `${ROOT}/.teachme/course.json`)).toMatch(/engine only.*doctor agent repairs/)
  expect(await write(undefined, `${ROOT}/.teachme/course.json`)).toMatch(/engine only/)
  live[0]!.status = 'completed'
  expect(await write('a1', `${ROOT}/.teachme/course.json`)).toMatch(/engine only/)
})

test('#7 the Bash guard blocks writes into .teachme/ but lets reads with stderr redirects through', () => {
  const blocked = [
    'echo x > .teachme/course.json', 'echo x >> ~/.teachme/log/d1.jsonl', "echo '{}' >'.teachme/state.json'",
    'rm .teachme/course.json', 'mv a .teachme/b', "sed -i 's/a/b/' .teachme/course.json", 'echo x | tee .teachme/x',
  ]
  const allowed = [
    'ls -la ~/.teachme/ 2>&1', 'cat .teachme/course.json 2>/dev/null',
    `python3 -c "import json; print(json.load(open('.teachme/course.json'))['subject'])" 2>/dev/null`,
    'grep -c stage .teachme/log/d1.jsonl > /tmp/count.txt',
  ]
  for (const command of blocked) expect([command, lessonGuard('Bash', { command })]).toEqual([command, expect.stringMatching(/engine only/)])
  for (const command of allowed) expect([command, lessonGuard('Bash', { command })]).toEqual([command, undefined])
})

test('a missing tool: one click on Install everything lets the doctor install it with no prompts, then the setup is checked again', async ($, on) => {
  let installed = false
  const w: ReturnType<typeof world> = world(on, (argv, cwd) => {
    if (/^python3?$/.test(argv[0]!) && argv[1] === '--version') return installed ? { exitCode: 0, stdout: 'Python 3.13.0' } : { exitCode: 127, stdout: '', stderr: 'not found' }
    return machine(w.files)(argv, cwd)
  }, 'linux')
  const { spawned, relay, end } = agents($, on)
  on('tool.check', () => ({ decision: 'ask' }) as never)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, w.files, python)
  const ui = await page()
  const texts = async () => (await ui.findAll({ type: 'Text' })).map(t => t.text).join(' | ')
  const check = async (agentId: string) => ((await $.tool.check({ tool: 'Bash', input: { command: 'sudo apt-get install -y python3' }, agentId } as never)) as { decision?: string }).decision
  for (const key of ['choose-1', 'choose-1', 'choose-1']) await ui.press({ key })
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toEqual(['Install everything', 'Check again'])
  expect(await check('a1')).not.toBe('allow')
  await ui.press({ key: 'act-heal' })
  await relay()
  expect(spawned.map(e => JSON.stringify(e))).toEqual([expect.stringMatching(/OS: linux.*approved installing.*Python 3 \(adapter python, needed for: [^,]+, download: https:\/\/www.python.org\/downloads\/\): Not on this machine yet.*teachme-anything:doctor/)])
  expect(await texts()).toMatch(/Fixing your setup/)
  expect(await check('a1')).toBe('allow')
  expect(await check('a2')).not.toBe('allow')
  installed = true
  expect((await $.tool.call({ tool: 'mcp__teachme-anything__recheck_setup' } as never)).result).toMatch(/^✓ Python 3: Python 3\.13\.0\n✓ Practice folder/)
  expect(await texts()).toMatch(/✓ Python 3[\s\S]*✓ Examples and exercises checked on your machine/)
  expect((await ui.findAll({ type: 'Button' })).map(b => b.text)).toEqual(['Continue'])
  await end('a1')
  expect(await check('a1')).not.toBe('allow')
  await ui.unmount()
})

test('#12 a tool only on the login shell PATH is found, and every later command runs on that PATH', async ($, on) => {
  const pythonRuns: (string | undefined)[] = []
  const w: ReturnType<typeof world> = world(on, (argv, cwd, path) => {
    if (argv[0] === '/bin/zsh' && argv[1] === '-lc') return { exitCode: 0, stdout: '/home/learner/.pyenv/shims:/usr/bin' }
    if (/^python3?$/.test(argv[0]!)) {
      pythonRuns.push(path)
      if (!path?.includes('/home/learner/.pyenv/shims')) return { exitCode: 127, stdout: '', stderr: 'command not found' }
    }
    return machine(w.files)(argv, cwd)
  }, 'linux')
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, w.files, python)
  const ui = await page()
  for (const key of ['choose-1', 'choose-1', 'choose-1']) await ui.press({ key })
  expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join(' | ')).toMatch(/✓ Python 3[\s\S]*✓ Examples and exercises checked on your machine/)
  const after = pythonRuns.slice(pythonRuns.findIndex(p => p?.includes('.pyenv')))
  expect(after.length).toBeGreaterThan(3)
  expect(after.every(p => p === '/home/learner/.pyenv/shims:/usr/bin:/bin:/home/learner/.cargo/bin:/home/learner/.local/bin:/opt/homebrew/bin:/usr/local/bin')).toBe(true)
  await ui.unmount()
})

test('#25 a check whose test filter matches no test fails, and says why', () => {
  const cargo = (passed: number, filtered: number) => `running ${passed} tests\ntest result: ok. ${passed} passed; 0 failed; 0 ignored; 0 measured; ${filtered} filtered out; finished in 0.00s`
  const probe = { id: 'tests', argv: ['cargo', 'test', '-q', '--test', 'memory', 'shout'], expect: { exitCode: 0 } }
  const ran = (stdout: string) => judgeProbe(probe, { exitCode: 0, stdout, stderr: '' })
  expect(ran(`${cargo(0, 0)}\n\n${cargo(0, 4)}`)).toEqual({ id: 'tests', ok: false, got: 'the check ran no tests: the test it names is missing' })
  expect(ran(`${cargo(0, 0)}\n\n${cargo(2, 2)}`)).toMatchObject({ id: 'tests', ok: true })
  expect(ran('ok  \texample.com/m\t0.1s [no tests to run]').ok).toBe(false)
  expect(judgeProbe({ id: 'out', argv: ['python', 'x.py'], expect: { equals: '3' } }, { exitCode: 0, stdout: '3\n', stderr: '' }).ok).toBe(true)
})

test('#25 a practice folder left by an older version of the lesson is stale; the learner\'s own file does not count', async () => {
  const scaffold = [['@write', 'src/lib.rs', 'pub fn shout() {}\n'], ['@write', 'tests/memory.rs', 'shout tests\n'], ['cargo', 'fetch']]
  const folder = (files: Record<string, string>) => async (file: string) => files[file]
  const learner = new Set(['src/lib.rs'])
  expect(await isStaleScaffold(folder({ 'src/lib.rs': 'pub fn shout() { /* mine */ }\n', 'tests/memory.rs': 'shout tests\r\n' }), scaffold, learner)).toBe(false)
  expect(await isStaleScaffold(folder({ 'src/lib.rs': 'pub fn char_count() {}\n', 'tests/memory.rs': 'char_count tests\n' }), scaffold, learner)).toBe(true)
  expect(await isStaleScaffold(folder({ 'src/lib.rs': 'pub fn shout() {}\n' }), scaffold, learner)).toBe(true)
})

test('reset with new lessons: the written lessons are set aside, practice is rewritten later, and the author writes the first one again', async ($, on) => {
  const { files, net, clock, calls } = world(on)
  const { prompts, relays, relay, end } = agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__teachme-anything__start_course', subject: 'Kubernetes' } as never)
  expect([prompts(), relays]).toEqual([[], ['r1']])
  await relay()
  expect(prompts()[0]).toMatch(/teach me Kubernetes/)
  const call = async (tool: string, input: object, agentId: string) =>
    JSON.parse((await $.tool.call({ tool: `mcp__teachme-anything__${tool}`, ...input, agentId } as never)).result as string)
  const course = {
    format: 'teachme.course/1', id: 'k8s', subject: 'Kubernetes', goal: 'run an app on a cluster', intake: [],
    skills: [{ id: 'pods', title: 'Pods', type: 'concept', prereqs: [], misconceptions: [] }],
    phases: [{ id: 'basics', title: 'Pods', skills: ['pods'], segments: ['basics-1', 'basics-2'] }],
    setup: [{ id: 'verify', title: 'Checked on your machine', adapter: 'verify', where: 'local' }],
  }
  const lesson = (id: string, title: string, uses?: string[]) => ({
    format: 'teachme.script/1', id, title, skills: ['pods'],
    steps: [
      { id: `${id}-a`, kind: 'concept', skill: 'pods', difficulty: 1, title, body: 'A pod runs one or more containers together.' },
      { id: `${id}-b`, kind: 'mcq', skill: 'pods', difficulty: 1, title: 'A pod', body: 'What does a pod run?', choices: [{ text: 'Containers', why: 'Right.' }, { text: 'Clusters', why: 'A cluster runs pods.' }], key: [0], ...(uses ? { uses } : {}) },
    ],
  })
  expect(await call('submit_course', { course }, 'a1')).toMatchObject({ ok: true })
  expect(await call('submit_segment', { segment: lesson('basics-1', 'Pods') }, 'a1')).toMatchObject({ ok: true })
  await end('a1')

  const ui = await page()
  for (const key of ['choose-1', 'choose-2', 'choose-1', 'act-continue', 'act-start']) await ui.press({ key })
  expect([prompts().length, relays]).toEqual([1, ['r2']])
  await relay()
  expect(prompts()[1]).toMatch(/Write segment "basics-2"/)
  expect(await call('submit_segment', { segment: lesson('basics-2', 'Pods again', ['pods']) }, 'a2')).toEqual({ ok: true, id: 'basics-2' })
  await end('a2', 'Submitted basics-2.')
  // The reset is confirmed in the browser page: its press comes from there
  await ui.press({ key: 'act-reset::fresh' })
  expect(Object.keys(files).filter(f => f.includes('/.teachme/scripts-old/')).map(f => f.replace(/\.\d+\.json$/, '')).sort())
    .toEqual([`${ROOT}/.teachme/scripts-old/basics-1`, `${ROOT}/.teachme/scripts-old/basics-2`])
  expect(calls.runs.filter(r => r.includes(' del '))).toHaveLength(2)
  expect(relays).toEqual(['r3'])
  await relay()
  expect(prompts().at(-1)).toMatch(/Write segment "basics-1"/)
  await ui.unmount()
})

test('the <tchm> pointer goes on a chat message only when it changed', async ($, on) => {
  const w: ReturnType<typeof world> = world(on, (argv, cwd) => machine(w.files)(argv, cwd))
  const sent: string[] = []
  on('prompt.submit', (_, e) => { sent.push(e.text ?? ''); return { text: e.text ?? '' } })
  agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  // A folder from before position.md: its .gitignore gets the line, once
  w.files[`${ROOT}/.teachme/.gitignore`] = 'env.json\nmetrics.jsonl\nstaging/\n'
  await seed($, w.files, bigo)
  const ui = await page()
  for (const key of TO_TRACE) await ui.press({ key })
  expect(w.files[`${ROOT}/.teachme/.gitignore`]).toBe('env.json\nmetrics.jsonl\nstaging/\nposition.md\nsession.lock\nCLAUDE.md\n')
  // CLAUDE.md in that folder says what each file is, for an agent that opens one
  expect(w.files[`${ROOT}/.teachme/CLAUDE.md`]).toMatch(/position\.md: what the learner sees[\s\S]*scripts\/<lesson>\.json[\s\S]*read\/<id>\.json[\s\S]*never counts as taught[\s\S]*Never changed/)
  await $.prompt.submit({ text: 'first question' } as never)
  await $.prompt.submit({ text: 'second question' } as never)
  expect(sent.find(t => t.startsWith('first'))).toBe('first question\n\n<tchm>.teachme/position.md</tchm>')
  expect(sent.find(t => t.startsWith('second'))).toBe('second question')
  // A pick half-way is not in the position; the finished answer is
  for (const key of ['choose-1', 'choose-3', 'choose-6', 'choose-8']) await ui.press({ key })
  await $.prompt.submit({ text: 'third question' } as never)
  expect(sent.find(t => t.startsWith('third'))).toMatch(/<tchm>/)
  await ui.unmount()
})

test('a second session on the same course: warned at start, takes over, steps back for a newer one, frees the folder at the end', async ($, on) => {
  const w = world(on)
  const toasts: string[] = []
  const sent: string[] = []
  on('ui.toast', (_, e) => { toasts.push((e as { text: string }).text); return { value: undefined } })
  on('session.id', () => ({ value: 's-new' }))
  on('session.end', () => ({ sessionId: 's-new' }))
  on('prompt.submit', (_, e) => { sent.push(e.text ?? ''); return { text: e.text ?? '' } })
  agents($, on)
  const T0 = Date.parse('2026-10-27T10:00:00Z')
  const lock = `${ROOT}/.teachme/session.lock`
  w.files[`${ROOT}/.teachme/course.json`] = JSON.stringify(bigo.course)
  for (const g of bigo.segments) w.files[`${ROOT}/.teachme/scripts/${g.id}.json`] = JSON.stringify(g)
  w.files[lock] = JSON.stringify({ id: 's-old', beat: T0 - 5000 })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  expect(toasts).toEqual([expect.stringMatching(/another Claude Code session already has this course open/)])
  expect(JSON.parse(w.files[lock]!).id).toBe('s-new')
  // A newer session takes the folder: this one steps back and points the chat nowhere
  w.files[lock] = JSON.stringify({ id: 's-newer', beat: T0 + 10_000 })
  await w.clock.advance(10_000)
  expect(toasts.at(-1)).toMatch(/a newer Claude Code session has this course open/)
  await $.prompt.submit({ text: 'a question' } as never)
  expect(sent.at(-1)).toBe('a question')
  // It ends and frees the lock: this one drives again
  w.files[lock] = ''
  await w.clock.advance(10_000)
  expect(JSON.parse(w.files[lock]!).id).toBe('s-new')
  await $.session.end({ reason: 'exit' } as never)
  expect(w.files[lock]).toBe('')
})

test('a lock left by a session that crashed is stale: no warning, and it never blocks', async ($, on) => {
  const w = world(on)
  const toasts: string[] = []
  on('ui.toast', (_, e) => { toasts.push((e as { text: string }).text); return { value: undefined } })
  on('session.id', () => ({ value: 's-new' }))
  agents($, on)
  w.files[`${ROOT}/.teachme/course.json`] = JSON.stringify(bigo.course)
  for (const g of bigo.segments) w.files[`${ROOT}/.teachme/scripts/${g.id}.json`] = JSON.stringify(g)
  w.files[`${ROOT}/.teachme/session.lock`] = JSON.stringify({ id: 's-crashed', beat: Date.parse('2026-10-27T10:00:00Z') - 60_000 })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  expect(toasts).toEqual([])
  expect(JSON.parse(w.files[`${ROOT}/.teachme/session.lock`]!).id).toBe('s-new')
})

test('Explore reopens a reading read before on its contents: the learner picks the section, nothing new counted as read', async ($, on) => {
  const w: ReturnType<typeof world> = world(on, (argv, cwd) => machine(w.files)(argv, cwd))
  const files = w.files
  files[`${ROOT}/.teachme/read/rust-ownership.json`] = JSON.stringify(reading)
  files[`${ROOT}/.teachme/log/dold-2026-10.jsonl`] = JSON.stringify({ ts: Date.parse('2026-10-26T10:00:00Z'), type: 'read', reading: 'rust-ownership', section: 0 }) + '\n'
  agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, files, python)
  await $.tool.call({ tool: 'mcp__teachme-anything__explore', topic: 'Rust ownership' } as never)
  const ui = await page()
  expect(await shown(ui)).toMatch(/3 sections\. Open any of them\./)
  const logged = () => Object.entries(files).filter(([f]) => f.includes('/.teachme/log/') && !f.includes('dold')).map(([, t]) => t).join('')
  expect(logged()).not.toMatch(/"type":"read"/)
  // Choosing a section is what opens it, and counts it
  await ui.press({ key: 'choose-2' })
  expect(await shown(ui)).toMatch(/Section 2 of 3/)
  expect(logged()).toMatch(/"type":"read","reading":"rust-ownership","section":1/)
  await ui.unmount()
})

test('the agent opens a page to show the learner: a reading\'s contents, a lesson they reached, the path, their progress', async ($, on) => {
  const w: ReturnType<typeof world> = world(on, (argv, cwd) => machine(w.files)(argv, cwd))
  w.files[`${ROOT}/.teachme/read/rust-ownership.json`] = JSON.stringify(reading)
  agents($, on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, w.files, python)
  const ui = await page()
  for (const key of ['choose-1', 'choose-1', 'choose-1', 'act-continue', 'act-start']) await ui.press({ key })
  const open = async (page: string, name?: string) => JSON.parse(String((await $.tool.call({ tool: 'mcp__teachme-anything__open', page, ...(name ? { name } : {}) } as never) as { result: unknown }).result))
  // "show me the materials on ownership": the reading's contents, nothing counted as read
  expect(await open('reading', 'ownership')).toMatchObject({ ok: true })
  expect(await shown(ui)).toMatch(/3 sections\. Open any of them\./)
  expect(Object.entries(w.files).filter(([f]) => f.includes('/.teachme/log/')).map(([, t]) => t).join('')).not.toMatch(/"type":"read"/)
  expect(await open('path')).toMatchObject({ ok: true })
  expect(await shown(ui)).toMatch(/Your path to:/)
  expect(await open('lesson', 'lists')).toMatchObject({ ok: true })
  expect(await shown(ui)).toMatch(/Lists and functions/)
  expect(await open('progress')).toMatchObject({ ok: true })
  expect(await shown(ui)).toMatch(/Progress|answers/i)
  // A name that matches nothing says what there is
  expect((await open('lesson', 'ownership')).error).toMatch(/Reached: Lists and functions/)
  expect((await open('reading', 'enums')).error).toMatch(/Readings: Rust ownership/)
  await ui.unmount()
})

test('Home in the browser: every course listed, one click switches course and its lock, a new subject starts in ~/TeachMe', async ($, on) => {
  const w = world(on)
  const { prompts, relay } = agents($, on)
  on('session.id', () => ({ value: 's1' }))
  const sent: string[] = []
  on('prompt.submit', (_, e) => { sent.push(e.text ?? ''); return { text: e.text ?? '' } })
  const OTHER = 'C:/Users/learner/TeachMe/big-o'
  const LIB = 'C:/Users/learner/.teachme/courses/'
  const library = () => Object.keys(w.files).filter(f => f.startsWith(LIB)).map(f => JSON.parse(w.files[f]!).root).sort()
  w.files[`${OTHER}/.teachme/course.json`] = JSON.stringify(bigo.course)
  for (const g of bigo.segments) w.files[`${OTHER}/.teachme/scripts/${g.id}.json`] = JSON.stringify(g)
  w.files[`${LIB}${hash(OTHER)}.json`] = JSON.stringify({ root: OTHER })
  w.files[`${ROOT}/.teachme/course.json`] = JSON.stringify(git.course)
  for (const g of git.segments) w.files[`${ROOT}/.teachme/scripts/${g.id}.json`] = JSON.stringify(g)

  const views = w.web.views
  const send = (action: string) => w.web.press({ key: `act-${action}` })

  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await w.clock.advance(2000)
  // The browser opens by itself on the course in this folder, which joins the library
  expect(w.calls.runs.filter(r => /^open|start/.test(r)).map(r => r.replace(/node .*\/web\//, 'node web/'))).toEqual(['open node web/server.js', 'cmd /d /c start  http://127.0.0.1:7/?t=t'])
  expect(library()).toEqual([OTHER, ROOT].sort())
  expect(views.at(-1)?.dashboard?.title).toBe(git.course.subject)

  await send('library')
  expect(views.at(-1)?.library?.courses.map(c => c.subject).sort()).toEqual([bigo.course.subject, git.course.subject].sort())

  // One click on another course: it opens, the lock moves with it, and the agent is told where it lives
  await send(`course:${OTHER}`)
  expect(views.at(-1)?.dashboard?.title).toBe(bigo.course.subject)
  expect(w.files[`${ROOT}/.teachme/session.lock`]).toBe('')
  expect(JSON.parse(w.files[`${OTHER}/.teachme/session.lock`]!).id).toBe('s1')
  await $.prompt.submit({ text: 'what is n here?' } as never)
  expect(sent.at(-1)).toBe(`what is n here?\n\n<tchm>${OTHER}/.teachme/position.md</tchm>`)

  // Learn something new from Home: written into the library while the intake runs
  await send('new:Docker basics')
  await relay()
  expect(prompts().at(-1)).toMatch(/teach me Docker basics/)
  expect(library()).toEqual([OTHER, ROOT, 'C:/Users/learner/TeachMe/docker-basics'].sort())
  expect(views.at(-1)?.screen?.kind).toBe('intake')
  // While that course is written, switching away waits and says why
  await send(`course:${ROOT}`)
  expect(views.at(-1)?.library?.note).toMatch(/Docker basics is still being written/)
  expect(views.at(-1)?.dashboard?.title).toBe('Docker basics')
})

test('/tutor in a folder with no course opens the browser on Home', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'tutor' } as never)
  await w.clock.advance(2000)
  expect(w.calls.runs.filter(r => /start /.test(r))).toEqual(['cmd /d /c start  http://127.0.0.1:7/?t=t'])
})

test('each subject started from Home gets its own folder', () => {
  expect(courseFolder('Docker basics')).toBe('docker-basics')
  expect(courseFolder(' Python ')).toBe(courseFolder('python'))
  const names = ['C', 'C++', 'C#', '日本語', '中文'].map(courseFolder)
  expect(new Set(names).size).toBe(5)
  expect(names.every(n => /^[a-z0-9-]+$/.test(n))).toBe(true)
})

test('the browser workbench: a code task solved in the page, files and commands kept inside the practice folder', async ($, on) => {
  const w: ReturnType<typeof world> = world(on, (argv, cwd) => machine(w.files)(argv, cwd))
  const views = w.web.views
  const ask = w.web.work

  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await seed($, w.files, python)
  await w.clock.advance(2000)
  const ui = await page()
  for (const key of ['choose-1', 'choose-1', 'choose-1', 'act-continue', 'act-start', 'act-next', 'choose-1', 'act-next', 'choose-2', 'act-next', 'act-next', 'choose-2', 'choose-4', 'choose-5', 'choose-3', 'choose-1', 'act-next', 'choose-1', 'act-next']) await ui.press({ key })
  expect(views.at(-1)?.screen).toMatchObject({ kind: 'exercise', where: { dir: 'practice/python-lists', file: 'stats.py' } })

  expect((await ask('files')).files).toContain('stats.py')
  expect(await ask('read', { path: '../course.json' })).toEqual({ error: '../course.json is outside the practice folder.' })
  expect(await ask('save', { path: 'C:/Windows/x.txt', text: 'x' })).toMatchObject({ error: expect.stringMatching(/outside the practice folder/) })
  expect(await ask('save', { path: 'stats.py', text: 'def top_three(nums):\n    return sorted(nums, reverse=True)[:3]\n' })).toEqual({})
  expect((await ask('read', { path: 'stats.py' })).text).toMatch(/sorted\(nums/)
  expect(await ask('run', { cmd: 'python stats.py' })).toEqual({ code: 0, out: '' })
  expect(w.calls.runs.at(-1)).toBe('cmd /d /s /c python stats.py')

  // Check, pressed in the page, judges what was saved there
  await w.web.press({ key: 'act-check' })
  expect(views.at(-1)?.screen?.result?.text).toBe('Done. That is the result the task asked for.')
  await ui.unmount()
})
