'use strict'
;(function () {
  const root = document.getElementById('root')
  const side = document.getElementById('side')
  const crumb = document.getElementById('crumb')
  const status = document.getElementById('status')
  const toggle = document.getElementById('path-toggle')
  const confirmBox = document.getElementById('confirm')

  // The token comes once in the link Claude Code opens; kept here, and taken out of the address bar
  const fromLink = new URLSearchParams(location.search).get('t')
  if (fromLink) { localStorage.setItem('teachme.token', fromLink); history.replaceState(null, '', '/') }
  const token = localStorage.getItem('teachme.token') ?? ''

  let screen = null
  let dashboard = null
  let library = null
  // Home lists every course; Lesson is the one open now. No course open means Home
  let page = 'lesson'
  const SUGGESTED = ['Python', 'Git', 'SQL', 'JavaScript', 'Docker', 'Rust', 'Linux command line', 'Regular expressions']
  let link = 'down'
  let isWaiting = false
  let refocus

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
  const inline = p => p
    .replace(/`([^`]+)`/g, (_, c) => `<code>${c.replace(/\*/g, '&#42;')}</code>`)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
  const table = p => {
    const rows = p.split('\n').filter(l => !/^\|\s*-/.test(l.trim())).map(l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => inline(c.trim())))
    return `<table class="data"><thead><tr>${rows[0].map(c => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.slice(1).map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`
  }
  const block = p => {
    const ls = p.split('\n')
    const all = re => ls.every(l => re.test(l.trim()))
    if (all(/^\|/)) return table(p)
    if (all(/^[-*] /)) return `<ul class="doc">${ls.map(l => `<li>${inline(l.trim().slice(2))}</li>`).join('')}</ul>`
    if (all(/^\d+[.)] /)) return `<ol class="doc">${ls.map(l => `<li>${inline(l.trim().replace(/^\d+[.)] /, ''))}</li>`).join('')}</ol>`
    if (all(/^&gt; ?/)) return `<blockquote>${inline(ls.map(l => l.trim().replace(/^&gt; ?/, '')).join('<br>'))}</blockquote>`
    const h = /^#{1,4} (.+)$/.exec(p.trim())
    if (h && ls.length === 1) return `<h3>${inline(h[1])}</h3>`
    return `<p>${inline(p).replace(/\n/g, '<br>')}</p>`
  }
  const codeBlock = (src, lang) => `<pre class="code"><code>${numbered(hl(src, lang?.toLowerCase()))}</code></pre>`
  const kindOf = l => /^\|/.test(l) ? 't' : /^[-*] /.test(l) ? 'u' : /^\d+[.)] /.test(l) ? 'o' : /^&gt; ?/.test(l) ? 'q' : 'p'
  const runs = p => p.split('\n').reduce((a, l) => { const k = kindOf(l.trim()); if (a.length && a[a.length - 1].k === k) a[a.length - 1].ls.push(l); else a.push({ k, ls: [l] }); return a }, [])
  const para = p => /^(`[^`\n]+`\n)+`[^`\n]+`$/.test(p.trim()) ? codeBlock(p.trim().split('\n').map(l => l.slice(1, -1)).join('\n')) : runs(esc(p)).map(r => block(r.ls.join('\n'))).join('')
  const md = s => String(s ?? '').split(/^```(\w*)[^\n]*\n([\s\S]*?)^```[ \t]*$/m).map((p, i, all) =>
    i % 3 === 2 ? codeBlock(p.replace(/\n$/, ''), all[i - 1]) : i % 3 === 0 ? p.split(/\n{2,}/).filter(b => b.trim()).map(para).join('') : '').join('')

  const COMMENT = { python: '#', py: '#', sh: '#', bash: '#', shell: '#', powershell: '#', ps1: '#', ruby: '#', yaml: '#', toml: '#', r: '#', sql: '--', js: '//', javascript: '//', ts: '//', typescript: '//', java: '//', c: '//', cpp: '//', cs: '//', go: '//', rust: '//', kotlin: '//', swift: '//', php: '//' }
  const KW = {
    python: 'and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield',
    js: 'async await break case catch class const continue default delete do else export extends finally for from function if import in instanceof let new of return static super switch this throw try typeof var void while yield',
    rust: 'as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while',
    go: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var',
    sql: 'select from where and or not in is as join left right inner outer on group by order having limit offset insert into values update set delete create table drop alter index primary key distinct union all case when then else end',
    sh: 'if then else elif fi for while do done case esac in function return local export',
  }
  for (const k in KW) KW[k] = new Set(KW[k].split(' '))
  for (const [a, b] of [['py', 'python'], ['javascript', 'js'], ['ts', 'js'], ['typescript', 'js'], ['rs', 'rust'], ['bash', 'sh'], ['shell', 'sh']]) KW[a] = KW[b]
  const CONST = /^(True|False|None|true|false|null|undefined|nil|NULL|TRUE|FALSE)$/
  const hl = (src, lang) => String(src ?? '').split('\n').map(line => {
    const kw = KW[lang] ?? new Set(), ci = lang === 'sql'
    const marks = lang in COMMENT ? [COMMENT[lang]] : lang ? [] : ['#', '//']
    let out = '', i = 0
    while (i < line.length) {
      const ch = line[i]
      const mark = marks.find(m => line.startsWith(m, i) && (i === 0 || /\s/.test(line[i - 1])))
      if (mark) { out += `<span class="t-c">${esc(line.slice(i))}</span>`; break }
      if (ch === '"' || ch === "'" || (ch === '`' && marks.includes('//'))) {
        let j = i + 1
        while (j < line.length && line[j] !== ch) j += line[j] === '\\' ? 2 : 1
        out += `<span class="t-s">${esc(line.slice(i, j + 1))}</span>`
        i = j + 1
        continue
      }
      const num = /^\d+(\.\d+)?/.exec(line.slice(i))
      if (num && (i === 0 || !/[\w.]/.test(line[i - 1]))) { out += `<span class="t-n">${num[0]}</span>`; i += num[0].length; continue }
      const word = /^[A-Za-z_]\w*/.exec(line.slice(i))
      if (word && (i === 0 || !/\w/.test(line[i - 1]))) {
        const w = word[0]
        const cls = CONST.test(w) ? 't-n' : kw.has(ci ? w.toLowerCase() : w) ? 't-k' : /^\s*\(/.test(line.slice(i + w.length)) ? 't-f' : ''
        out += cls ? `<span class="${cls}">${w}</span>` : w
        i += w.length
        continue
      }
      out += esc(ch)
      i++
    }
    return out
  }).join('\n')
  const numbered = html => html.split('\n').map(l => `<span class="ln">${l}</span>`).join('\n')
  const OUT_ERR = /^(Traceback|\s+File "|\w*(Error|Exception)\b|error[:[]|fatal:|ERROR\b|FAIL\b)/
  const OUT_WARN = /^(warning[:[]|Warning\b|WARN\b|hint:)/i
  const output = s => String(s).split('\n').map(l => OUT_ERR.test(l) ? `<span class="t-err">${esc(l)}</span>` : OUT_WARN.test(l) ? `<span class="t-warn">${esc(l)}</span>` : esc(l)).join('\n')

  const MARK = { ok: ['✓', 'done'], todo: ['○', 'to do'], fail: ['!', 'needs attention'], run: ['◌', 'running'], now: ['●', 'current'], half: ['◐', 'learning'], read: ['▤', 'reading'] }
  const TONE = { right: '✓', wrong: '!', wait: '◌', info: 'i' }
  const KEY = { n: 'N', enter: 'Enter', h: 'H', a: 'A', b: 'B', g: 'G', p: 'P', r: 'R', u: 'U', s: 'S', d: 'D', e: 'E', c: 'C', left: '←' }
  const LESSON_TEXT = { done: 'Done', now: '', ready: 'Ready', writing: 'Being written…', failed: 'Could not be written', todo: 'Written when you get there' }
  const pct = (done, total) => total ? Math.round(done / total * 100) : 0
  const sym = (s, label) => `<span class="sym" ${label ? `role="img" aria-label="${esc(label)}"` : 'aria-hidden="true"'}>${s}</span>`
  const bar = (done, total) => `<span class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}"><i data-w="${pct(done, total)}"></i></span>`
  const kbd = a => a.key && KEY[a.key] ? `<kbd>${KEY[a.key]}</kbd>` : ''
  const markSym = m => m === 'right' ? sym('✓', 'right') : m === 'wrong' ? sym('✕', 'not right') : ''
  const target = el => el?.dataset?.action ? `[data-action="${el.dataset.action}"]` : el?.dataset?.choose ? `[data-choose="${el.dataset.choose}"]` : undefined

  // The workbench: the practice folder's files in an editor, and a command box. Built once and moved into each
  // exercise card as it is redrawn, so what the learner typed survives every update
  const bench = document.createElement('section')
  bench.className = 'bench'
  bench.innerHTML = `
    <div class="bench-head"><span class="label">Your practice folder</span><code class="bench-dir"></code><button class="ghost small" type="button" data-bench="files" title="Show files made by your commands">Refresh</button></div>
    <div class="files" role="tablist" aria-label="Files"></div>
    <div class="editor">
      <div class="editor-bar"><span class="fname"></span><span class="saved" role="status"></span><button class="ghost small" type="button" data-bench="save">Save<kbd>${/Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+'}S</kbd></button></div>
      <div class="code-host"></div>
    </div>
    <form class="cmd"><span class="prompt" aria-hidden="true">$</span><input name="cmd" autocomplete="off" spellcheck="false" placeholder="Type a command and press Enter" aria-label="Command to run in your practice folder"><button class="btn small" type="submit">Run</button></form>
    <pre class="cmd-out" hidden></pre>`
  const $b = sel => bench.querySelector(sel)
  const editor = window.TeachMeEditor.create($b('.code-host'), { onChange: () => benchState(), onSave: () => save() })
  const b = { dir: null, files: [], path: null, saved: '', busy: false, errors: [], history: [], at: 0, draft: '' }
  const dirty = () => b.path !== null && editor.value !== b.saved

  // File and line references in command output: stats.py:12, src/main.rs:12:5, File "/x/stats.py", line 12
  const ref = quote => new RegExp(String.raw`([\w./\\-]+\.[A-Za-z]\w*)(?:${quote}, line (\d+)|:(\d+)(?::\d+)?)`, 'g')
  // The longest file name that ends the path: lib/utils.py, not utils.py
  const fileOf = p => b.files.filter(f => p === f || p.endsWith(`/${f}`)).sort((x, y) => y.length - x.length)[0]
  const linked = html => html.replace(ref('&quot;'), (all, p, py, n) => {
    const file = fileOf(p)
    return file ? `<button type="button" class="jump" data-jump="${esc(file)}" data-line="${py ?? n}" title="Open ${esc(file)} at line ${py ?? n}">${all}</button>` : all
  })
  // Each reference becomes an error on its line: the message on the same line, else Python's last line, else the error above it
  function errorsIn(out) {
    const lines = out.split('\n')
    const isErr = l => OUT_ERR.test(l) && !/^(Traceback|\s+File ")/.test(l)
    const last = lines.findLast(isErr)
    let above
    return lines.flatMap(l => {
      const found = [...l.matchAll(ref('"'))].map(m => {
        const rest = l.slice(m.index + m[0].length).replace(/^[:\s]+/, '')
        return { file: fileOf(m[1]), line: Number(m[2] ?? m[3]), message: ((m[2] ? last : rest || above) || 'The error is here').trim() }
      })
      if (isErr(l)) above = l
      return found
    }).filter(e => e.file)
  }
  const markErrors = () => editor.mark(b.errors.filter(e => e.file === b.path))

  async function api(op, more = {}) {
    const r = await fetch('/api/work', { method: 'POST', headers: { 'content-type': 'application/json', 'x-teachme-token': token }, body: JSON.stringify({ op, ...more }) })
      .then(res => res.json(), () => ({ error: 'Claude Code did not answer.' }))
    return r ?? {}
  }

  function benchState(text) {
    $b('.saved').textContent = text ?? (b.path === null ? '' : dirty() ? 'Unsaved changes' : 'Saved')
    $b('.saved').classList.toggle('dirty', dirty())
  }

  function drawFiles() {
    $b('.files').innerHTML = b.files.length
      ? b.files.map(f => `<button type="button" role="tab" class="file${f === b.path ? ' on' : ''}" aria-selected="${f === b.path}" data-file="${esc(f)}">${esc(f)}</button>`).join('')
      : '<span class="quiet">No files yet.</span>'
    $b('.fname').textContent = b.path ?? 'Pick a file'
    benchState()
  }

  async function loadFiles(want) {
    const r = await api('files')
    b.files = r.files ?? []
    if (want && !b.files.includes(want)) b.files.push(want)
    drawFiles()
    if (want && want !== b.path) await openFile(want)
  }

  async function openFile(path) {
    if (dirty() && !(await save())) return
    benchState('Opening…')
    const r = await api('read', { path })
    // Not read (Claude Code busy or gone): never show the file as empty, a save would wipe it
    if (r.error && !/not there/.test(r.error)) return benchState(r.error)
    b.path = path
    b.saved = r.text ?? ''
    editor.open(b.saved, path)
    drawFiles()
    markErrors()
  }

  async function save() {
    if (!dirty()) return true
    benchState('Saving…')
    const text = editor.value
    const r = await api('save', { path: b.path, text })
    if (r.error) { benchState(r.error); return false }
    b.saved = text
    b.errors = b.errors.filter(e => e.file !== b.path)
    if (!b.files.includes(b.path)) { b.files.push(b.path); drawFiles() }
    benchState()
    return true
  }

  async function runCmd(cmd) {
    if (!cmd.trim() || b.busy) return
    await save()
    b.busy = true
    const out = $b('.cmd-out')
    out.hidden = false
    out.className = 'cmd-out'
    out.innerHTML = `<span class="t-c">$ ${esc(cmd)}</span>\n<span class="t-c">Running…</span>`
    $b('.cmd button').disabled = true
    const r = await api('run', { cmd })
    b.busy = false
    $b('.cmd button').disabled = false
    // A command may make or change files: list them first, so errors in new files link too
    await loadFiles()
    out.className = `cmd-out ${r.error || r.code ? 'failed' : 'ok'}`
    out.innerHTML = `<span class="t-c">$ ${esc(cmd)}</span>\n${r.error ? `<span class="t-err">${esc(r.error)}</span>` : linked(output(r.out || '(no output)'))}${r.code ? `\n<span class="t-warn">exit code ${esc(r.code)}</span>` : ''}`
    b.errors = r.code ? errorsIn(r.out ?? '') : []
    const open = b.path
    if (open && !dirty()) {
      const fresh = await api('read', { path: open })
      // Another file may be open by now, or typed in: then the late text is not for the editor
      if (b.path === open && !dirty() && fresh.text !== undefined && fresh.text !== b.saved) { b.saved = fresh.text; editor.replace(fresh.text) }
    }
    markErrors()
  }

  // Each screen: a new practice folder loads its files; a step that names a file opens it
  function syncBench(s) {
    if (!s?.where) return
    $b('.bench-dir').textContent = s.where.dir
    if (b.dir !== s.where.dir) { b.dir = s.where.dir; b.path = null; b.saved = ''; b.errors = []; editor.close(); $b('.cmd-out').hidden = true; loadFiles(s.where.file) }
    else if (s.where.file && s.where.file !== b.path && !dirty()) loadFiles(s.where.file)
  }

  bench.addEventListener('click', e => {
    const t = e.target.closest('button')
    if (!t || t.disabled || link !== 'up') return
    if (t.dataset.file) openFile(t.dataset.file)
    if (t.dataset.bench === 'save') save()
    if (t.dataset.bench === 'files') loadFiles()
    if (t.dataset.jump) (t.dataset.jump === b.path ? Promise.resolve() : openFile(t.dataset.jump)).then(() => b.path === t.dataset.jump && editor.goTo(Number(t.dataset.line)))
  })
  bench.addEventListener('submit', e => {
    e.preventDefault()
    const input = e.target.cmd
    if (input.value.trim() && input.value !== b.history.at(-1)) b.history.push(input.value)
    b.at = b.history.length
    b.draft = ''
    runCmd(input.value)
    input.select()
  })
  // Up and Down walk through the commands run before, like a terminal
  $b('.cmd input').addEventListener('keydown', e => {
    if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || !b.history.length) return
    e.preventDefault()
    if (b.at === b.history.length) b.draft = e.target.value
    b.at = Math.min(Math.max(b.at + (e.key === 'ArrowUp' ? -1 : 1), 0), b.history.length)
    e.target.value = b.history[b.at] ?? b.draft
  })

  // While a press is on its way nothing else in the lesson can be pressed; the workbench is not part of it
  const lock = () => document.querySelectorAll('#root button, #side button').forEach(x => { if (!bench.contains(x)) x.disabled = true })

  async function send(press) {
    if (isWaiting || link !== 'up') return
    // Check judges the files on disk, and any other press may move to another practice folder: save first
    if (dirty() && !(await save())) return
    isWaiting = true
    refocus = target(document.activeElement) ?? '.actions .btn'
    lock()
    const el = 'choose' in press ? document.querySelector(`[data-choose="${press.choose}"]`) : document.querySelector(`[data-action="${CSS.escape(press.action)}"]`)
    el?.classList.add('pressed')
    const ok = await fetch('/api/press', { method: 'POST', headers: { 'content-type': 'application/json', 'x-teachme-token': token }, body: JSON.stringify({ press }) })
      .then(r => r.ok, () => false)
    if (!ok) { isWaiting = false; draw(false) }
  }

  const lines = ls => `<ul class="lines">${ls.map(l => `<li class="${l.sub ? 'sub ' : ''}m-${l.mark}">${sym(...MARK[l.mark])}${l.action ? `<button class="link" data-action="${esc(l.action)}">${esc(l.text)}</button>` : `<span>${esc(l.text)}</span>`}${l.detail ? `<span class="detail">${esc(l.detail)}</span>` : ''}</li>`).join('')}</ul>`
  const chart = c => {
    const n = c.points.length, x = i => (8 + i * 190 / Math.max(1, n - 1)).toFixed(1), y = v => (54 - v * 48).toFixed(1)
    const grid = [0, 0.5, 1].map(v => `<line class="grid" x1="8" x2="198" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="0" y="${(Number(y(v)) + 2).toFixed(1)}">${v * 100}</text>`).join('')
    return `<figure class="chart"><svg viewBox="0 0 200 60" role="img" aria-label="${esc(c.label)}">${grid}<polyline points="${c.points.map((v, i) => `${x(i)},${y(v)}`).join(' ')}"/><circle cx="${x(n - 1)}" cy="${y(c.points[n - 1])}" r="2"/></svg><figcaption>${esc(c.label)}</figcaption></figure>`
  }

  function offline() {
    const place = screen?.progress?.label ?? screen?.title
    return `<section class="card notice">
      <h1 tabindex="-1">Claude Code is not running</h1>
      ${place ? `<p>Your place is saved: <strong>${esc(place)}</strong>.</p>` : ''}
      <p>Your lessons run on your own Claude Code subscription, so it needs to be open. Start it again and this page continues by itself:</p>
      <ol class="doc"><li>Open a terminal (or the Claude Code app).</li><li>Run <code>claude</code> in your learning folder.</li></ol>
      <p class="quiet">This page reconnects on its own. No need to reload.</p>
    </section>`
  }

  function lesson(s) {
    const out = []
    if (s.progress) out.push(`<div class="progress">${s.progress.action ? `<button class="link place" data-action="${esc(s.progress.action)}" title="Open your path">${esc(s.progress.label)}</button>` : `<span>${esc(s.progress.label)}</span>`}${bar(s.progress.done, s.progress.total)}</div>`)
    out.push(`<h1 tabindex="-1">${esc(s.title)}</h1>`)
    if (s.body) out.push(`<div class="body">${md(s.body)}</div>`)
    if (s.compare) out.push(`<div class="compare">${md(s.compare.text)}<p class="stops"><strong>Where it stops:</strong> ${esc(s.compare.stops)}</p></div>`)
    const lang = s.code?.lang?.toLowerCase()
    if (s.code) out.push(codeBlock(s.code.source, lang))
    if (s.frame) out.push(`<div class="frame" aria-live="polite"><span class="label">Frame ${s.frame.i + 1} of ${s.frame.n}</span>${s.frame.state ? `<pre><code>${esc(s.frame.state)}</code></pre>` : ''}${s.frame.code ? codeBlock(s.frame.code, lang) : ''}<p>${esc(s.frame.note)}</p></div>`)
    if (s.output !== undefined) out.push(`<div class="output"><span class="label">Output</span><pre><code>${output(s.output)}</code></pre></div>`)
    if (s.table) out.push(`<table class="data trace"><thead><tr>${s.table.columns.map(c => `<th>${esc(c)}</th>`).join('')}<th><span class="sr-only">result</span></th></tr></thead><tbody>${s.table.rows.map(r => `<tr>${r.cells.map((c, k) => `<td class="${r.at === k ? 'now' : c === '?' ? 'blank' : ''}">${r.at === k ? '<span class="sr-only">now: </span>' : ''}${esc(c)}</td>`).join('')}<td class="${r.mark ?? ''}">${markSym(r.mark)}</td></tr>`).join('')}</tbody></table>`)
    if (s.built) out.push(`<ol class="built" aria-label="Your order">${s.built.length ? s.built.map(b => `<li class="${b.mark ?? ''}"><code>${hl(b.text, lang)}</code>${markSym(b.mark)}</li>`).join('') : '<li class="empty">Click the lines below in order.</li>'}</ol>`)
    if (s.lines) out.push(lines(s.lines))
    if (s.tiles) out.push(`<dl class="tiles">${s.tiles.map(t => `<div><dt>${esc(t.label)}</dt><dd>${esc(t.value)}</dd></div>`).join('')}</dl>`)
    if (s.chart) out.push(chart(s.chart))
    if (s.groups) out.push(s.groups.map(g => `<h2>${esc(g.title)}</h2>${lines(g.lines)}`).join(''))
    if (s.choices) {
      const answered = s.choices.some(c => c.mark) || (s.result && s.result.tone !== 'info' && s.kind === 'question')
      out.push(`<div class="choices" role="group" aria-label="Choices">${s.choices.map(c => {
        const cls = c.mark ?? (answered || c.used ? 'dim' : '')
        if (c.used) return `<button class="choice used" data-choose="${c.n}" disabled aria-label="${c.n}: ${esc(c.text)}, placed"><span class="n">✓</span><span>${c.code ? `<code>${esc(c.code)}</code>` : esc(c.text)}</span></button>`
        const state = c.mark === 'right' ? ', your answer, right' : c.mark === 'wrong' ? ', your answer, not right' : c.mark === 'key' ? ', the right answer' : ''
        return `<button class="choice ${cls}" data-choose="${c.n}" ${answered ? 'disabled' : ''} ${c.here ? 'aria-current="true" ' : ''}aria-label="${c.n}: ${esc(c.text)}${c.done ? ', read' : ''}${c.here ? ', open now' : ''}${state}"><span class="n">${c.mark === 'right' || c.mark === 'key' ? '✓' : c.mark === 'wrong' ? '✕' : c.n}</span>${c.code ? `<pre><code>${hl(c.code, lang)}</code></pre>` : `<span>${esc(c.text)}${c.done ? ' <span class="done">✓</span>' : ''}${c.here ? ' <span class="here">here</span>' : ''}</span>`}${c.mark && c.why ? `<span class="why">${esc(c.why)}</span>` : ''}</button>`
      }).join('')}</div>`)
    }
    if (s.input) out.push(`<form class="other"><input type="text" maxlength="300" aria-label="${esc(s.input.placeholder)}" placeholder="${esc(s.input.placeholder)}"><button class="btn" type="submit">Send</button></form>`)
    if (s.hint) out.push(`<div class="hint"><strong>Hint ${s.hint.level}.</strong> ${esc(s.hint.text)}</div>`)
    const r = s.result
    out.push(`<div class="result ${r ? r.tone : ''}" role="status" aria-live="polite">${r ? `${sym(TONE[r.tone] ?? 'i')}<div>${md(r.text)}</div>` : ''}</div>`)
    const primary = s.actions.filter(a => a.primary), quiet = s.actions.filter(a => !a.primary)
    if (s.actions.length) out.push(`<div class="actions">${primary.map(a => `<button class="btn" data-action="${esc(a.id)}">${esc(a.label)}${kbd(a)}</button>`).join('')}${quiet.map(a => `<button class="ghost" data-action="${esc(a.id)}" ${a.key && KEY[a.key] ? `aria-keyshortcuts="${KEY[a.key]}"` : ''}>${esc(a.label)}${kbd(a)}</button>`).join('')}</div>`)
    if (s.more) out.push(`<details class="more"><summary>More about this</summary>${md(s.more)}</details>`)
    return `<section class="card k-${esc(s.kind)}">${out.join('')}</section>`
  }

  function path(d) {
    if (!d) return '<p class="quiet">Your path appears here once your course is written.</p>'
    const p = pct(d.overall.done, d.overall.total)
    return `<div class="course">
        <div class="ring" data-p="${p}"><span>${p}%</span></div>
        <div><h2>${esc(d.title)}</h2><p class="goal">${esc(d.goal)}</p></div>
      </div>
      <p class="overall">${esc(d.overall.label)}</p>
      <ol class="phases">${d.phases.map(ph => `
        <li class="phase ${ph.mark}">
          <div class="phase-head"><h3>${esc(ph.title)}</h3><span class="count">${ph.done}/${ph.total}</span>${ph.mark === 'todo' ? '' : `<button class="icon" data-reset="${esc(ph.id)}" data-title="${esc(ph.title)}" title="Start ${esc(ph.title)} over" aria-label="Start ${esc(ph.title)} over">↺</button>`}</div>
          ${bar(ph.progress ?? ph.done, ph.total)}
          <ol class="lessons">${ph.lessons.map(l => `<li class="lesson ${l.status}"><span class="dot" aria-hidden="true"></span>${l.status === 'done' ? `<button class="link" data-action="open:${esc(l.id)}" title="Look back at this lesson">${esc(l.title)}</button>` : `<span class="name">${esc(l.title)}</span>`}<span class="state">${esc(l.steps ?? LESSON_TEXT[l.status])}</span></li>`).join('')}</ol>
        </li>`).join('')}
      </ol>
      <div class="side-actions">
        <button class="ghost" data-action="progress">Progress</button>
        <button class="ghost" data-action="readings">Readings</button>
        <button class="ghost" data-action="explore">Explore a topic</button>
        <button class="ghost danger" data-reset="" data-title="${esc(d.title)}">Start the course over</button>
      </div>`
  }

  function ago(ms) {
    if (!ms) return ''
    const min = Math.round((Date.now() - ms) / 60000)
    return min < 2 ? 'just now' : min < 60 ? `${min} minutes ago` : min < 1440 ? `${Math.round(min / 60)} hours ago` : `${Math.round(min / 1440)} days ago`
  }

  function home() {
    const courses = library?.courses ?? []
    const [latest, ...rest] = courses
    const card = c => `<button class="course-card" data-course="${esc(c.root)}">
        <span class="cc-title">${esc(c.subject)}</span>
        <span class="cc-goal">${esc(c.goal)}</span>
        ${bar(c.done, c.total)}
        <span class="cc-meta">${esc(c.label || 'Not started')}${c.at ? ` · ${esc(ago(c.at))}` : ''}</span>
      </button>`
    return `<section class="home">
      ${library?.note ? `<p class="result wait">${sym('◌')}<span>${esc(library.note)}</span></p>` : ''}
      ${latest ? `<div class="continue card">
          <span class="label">Continue where you left off</span>
          <h1 tabindex="-1">${esc(latest.subject)}</h1>
          <p class="quiet">${esc(latest.now ? `Next: ${latest.now}` : latest.goal)}</p>
          ${bar(latest.done, latest.total)}
          <p class="cc-meta">${esc(latest.label)}</p>
          <div class="actions"><button class="btn" data-course="${esc(latest.root)}">Continue<kbd>Enter</kbd></button></div>
        </div>` : ''}
      <div class="card learn">
        <${latest ? 'h2' : 'h1 tabindex="-1"'}>What do you want to learn${latest ? ' next' : ''}?</${latest ? 'h2' : 'h1'}>
        <p class="quiet">Any language, tool or idea. Your course is written for you in about a minute, on your own Claude Code subscription: no API key, no extra cost.</p>
        <form class="learn-form"><input type="text" maxlength="80" name="subject" placeholder="e.g. Python, Git, SQL joins, Kubernetes" aria-label="What do you want to learn?"><button class="btn" type="submit">Start learning</button></form>
        <div class="chips" aria-label="Popular subjects">${SUGGESTED.filter(t => !courses.some(c => c.subject.toLowerCase() === t.toLowerCase())).map(t => `<button class="chip" data-new="${esc(t)}">${esc(t)}</button>`).join('')}</div>
      </div>
      ${rest.length ? `<h2 class="shelf-title">Your courses</h2><div class="course-grid">${rest.map(card).join('')}</div>` : ''}
    </section>`
  }

  function draw(isNew) {
    const y = window.scrollY
    // Redrawing takes the workbench out of the page: whoever was typing in it keeps typing
    const typing = bench.contains(document.activeElement) && document.activeElement
    status.className = `status ${link}`
    status.textContent = link === 'up' ? 'Connected' : link === 'wait' ? 'Connecting…' : 'Claude Code is off'
    const atHome = page === 'home' || (!screen && library)
    crumb.textContent = atHome ? 'Home' : dashboard?.title ?? ''
    document.title = !atHome && dashboard?.title ? `${dashboard.title} · Teach Me` : 'Teach Me'
    side.innerHTML = path(dashboard)
    side.hidden = atHome || !dashboard
    toggle.hidden = atHome || !dashboard
    root.innerHTML = link === 'down' ? offline()
      : atHome ? home()
      : !screen ? '<section class="card notice"><h1 tabindex="-1">Opening Teach Me…</h1><p class="quiet">Claude Code is getting it ready.</p></section>'
      : lesson(screen)
    if (isNew) root.firstElementChild?.classList.add('enter')
    if (!atHome && link !== 'down' && screen?.where) {
      const card = root.querySelector('.card')
      card?.insertBefore(bench, card.querySelector('.result'))
      if (typing?.isConnected) typing.focus({ preventScroll: true })
      syncBench(screen)
    }
    window.scrollTo(0, isNew ? 0 : y)
    document.querySelectorAll('.bar > i[data-w]').forEach(f => { f.style.width = `${f.dataset.w}%` })
    document.querySelectorAll('.ring[data-p]').forEach(r => r.style.setProperty('--p', r.dataset.p))
    if (link !== 'up') lock()
    bench.querySelectorAll('[data-bench], [data-file], .cmd button').forEach(x => { x.disabled = link !== 'up' || (b.busy && x.type === 'submit') })
  }

  document.addEventListener('click', e => {
    const t = e.target.closest('button')
    if (!t || t.disabled) return
    if (t.dataset.nav === 'home') goHome()
    else if (t.dataset.course) { page = 'lesson'; send({ action: `course:${t.dataset.course}` }) }
    else if (t.dataset.new) startNew(t.dataset.new)
    else if (t.dataset.action) { send({ action: t.dataset.action }); side.classList.remove('open'); toggle.setAttribute('aria-expanded', 'false') }
    else if (t.dataset.choose) send({ choose: Number(t.dataset.choose) })
    else if (t.dataset.reset !== undefined) askReset(t.dataset.reset, t.dataset.title)
    else if (t === toggle) { const open = side.classList.toggle('open'); side.scrollTop = 0; toggle.setAttribute('aria-expanded', String(open)) }
  })
  function goHome() {
    page = 'home'
    side.classList.remove('open')
    draw(true)
    root.querySelector('h1')?.focus({ preventScroll: true })
    askLibrary()
  }

  // The list is loaded fresh each visit, so progress made elsewhere shows
  function askLibrary() {
    if (link === 'up') fetch('/api/press', { method: 'POST', headers: { 'content-type': 'application/json', 'x-teachme-token': token }, body: JSON.stringify({ press: { action: 'library' } }) })
  }

  function startNew(subject) {
    if (!subject.trim() || link !== 'up') return
    page = 'lesson'
    screen = null
    send({ action: `new:${subject.trim()}` })
    draw(true)
  }

  document.addEventListener('submit', e => {
    if (e.target.matches('form.learn-form')) { e.preventDefault(); return startNew(e.target.subject.value) }
    if (!e.target.matches('form.other')) return
    e.preventDefault()
    const text = e.target.querySelector('input').value.trim()
    if (text) send({ text })
  })

  function askReset(phase, title) {
    document.getElementById('confirm-title').textContent = `Start ${title} over?`
    document.getElementById('confirm-text').textContent = 'Every answer, hint and review in it is cleared, and your practice files are backed up first. "Write new lessons" also has every lesson in it written again from scratch. This cannot be undone.'
    confirmBox.onclose = () => {
      const v = confirmBox.returnValue
      if (v) send({ action: `reset:${phase}${v === 'fresh' ? ':fresh' : ''}` })
    }
    confirmBox.returnValue = ''
    confirmBox.showModal()
  }

  document.addEventListener('keydown', e => {
    if (page === 'home' && e.key === 'Enter' && !/INPUT|TEXTAREA|BUTTON/.test(e.target.tagName) && library?.courses?.[0]) { page = 'lesson'; send({ action: `course:${library.courses[0].root}` }); return }
    if (page === 'home') return
    if (e.ctrlKey || e.metaKey || e.altKey || !screen || link !== 'up' || confirmBox.open || /INPUT|TEXTAREA/.test(e.target.tagName) || bench.contains(e.target)) return
    const k = e.key === 'ArrowLeft' ? 'left' : e.key.toLowerCase()
    if (/^[1-8]$/.test(k) && screen.choices?.some(c => c.n === Number(k)) && !screen.choices.some(c => c.mark)) { send({ choose: Number(k) }); e.preventDefault(); return }
    if (k === 'enter' && !['BUTTON', 'SUMMARY', 'A'].includes(document.activeElement?.tagName)) {
      const p = screen.actions.find(a => a.primary)
      if (p) { send({ action: p.id }); e.preventDefault() }
      return
    }
    const byKey = screen.actions.find(a => a.key === k)
    if (byKey) { send({ action: byKey.id }); e.preventDefault() }
  })

  function show(n) {
    // Explore's next section keeps the title, so a new place or text without a verdict is a new screen too
    const isNew = !screen || !n || screen.title !== n.title || screen.kind !== n.kind || ((!n.result || n.result.tone === 'info') && (screen.progress?.label !== n.progress?.label || screen.body !== n.body))
    const keep = refocus ?? target(document.activeElement)
    refocus = undefined
    screen = n
    isWaiting = false
    draw(isNew)
    const el = !isNew && keep && root.querySelector(keep)
    ;(isNew ? root.querySelector('h1') : el && !el.disabled ? el : keep && root.querySelector('.actions .btn'))?.focus({ preventScroll: true })
  }

  function connect() {
    const events = new EventSource(`/api/stream?t=${encodeURIComponent(token)}`)
    events.onmessage = m => {
      const msg = JSON.parse(m.data)
      if (msg.type === 'view') {
        link = msg.up ? 'up' : 'wait'
        dashboard = msg.dashboard ?? null
        if (msg.library) library = msg.library
        // A switch that has to wait says why, on Home
        if (msg.library?.note) page = 'home'
        // No course open yet: Home shows by itself once its list comes
        if (!msg.screen && !library && link === 'up') askLibrary()
        show(msg.screen)
      }
      if (msg.type === 'connection') {
        link = msg.up ? 'up' : 'wait'
        isWaiting = false
        // Claude Code came back after the page opened: ask for Home now, or the page waits for good
        if (msg.up && !screen && !library) askLibrary()
        draw(false)
      }
    }
    // The server ends with Claude Code: say so, and keep trying (EventSource reconnects by itself)
    events.onerror = () => { if (link !== 'down') { link = 'down'; isWaiting = false; draw(false) } }
  }

  draw(false)
  connect()
})()
