// The workbench editor: CodeMirror 6 with the page's own colours, bundled into web/public/editor.js (npm run build)
import { basicSetup } from 'codemirror'
import { EditorView, keymap } from '@codemirror/view'
import { EditorState } from '@codemirror/state'
import { indentWithTab } from '@codemirror/commands'
import { indentUnit, HighlightStyle, syntaxHighlighting, StreamLanguage } from '@codemirror/language'
import { completeAnyWord } from '@codemirror/autocomplete'
import { setDiagnostics, lintGutter } from '@codemirror/lint'
import { tags as t } from '@lezer/highlight'
import { python } from '@codemirror/lang-python'
import { javascript } from '@codemirror/lang-javascript'
import { rust } from '@codemirror/lang-rust'
import { go } from '@codemirror/lang-go'
import { java } from '@codemirror/lang-java'
import { cpp } from '@codemirror/lang-cpp'
import { sql } from '@codemirror/lang-sql'
import { json } from '@codemirror/lang-json'
import { html } from '@codemirror/lang-html'
import { css } from '@codemirror/lang-css'
import { markdown } from '@codemirror/lang-markdown'
import { yaml } from '@codemirror/lang-yaml'
import { php } from '@codemirror/lang-php'
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { toml } from '@codemirror/legacy-modes/mode/toml'
import { ruby } from '@codemirror/legacy-modes/mode/ruby'
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile'
import { kotlin, csharp } from '@codemirror/legacy-modes/mode/clike'

const BY_EXT = {
  py: python, js: javascript, mjs: javascript, cjs: javascript,
  jsx: () => javascript({ jsx: true }), ts: () => javascript({ typescript: true }), tsx: () => javascript({ jsx: true, typescript: true }),
  rs: rust, go, java, c: cpp, h: cpp, cc: cpp, cpp: cpp, hpp: cpp, sql, json, html: html, htm: html, css, md: markdown,
  yml: yaml, yaml, php,
  sh: () => StreamLanguage.define(shell), bash: () => StreamLanguage.define(shell), zsh: () => StreamLanguage.define(shell),
  toml: () => StreamLanguage.define(toml), rb: () => StreamLanguage.define(ruby),
  kt: () => StreamLanguage.define(kotlin), cs: () => StreamLanguage.define(csharp),
}

function languageFor(path) {
  const name = path.split('/').pop().toLowerCase()
  if (name === 'dockerfile') return StreamLanguage.define(dockerFile)
  const ext = name.includes('.') ? name.split('.').pop() : ''
  return BY_EXT[ext]?.() ?? []
}

// Indent the way the file already does; Go and Makefiles want real tabs
function unitFor(path, text) {
  if (/^\t/m.test(text) || /\.go$|(^|\/)makefile$/i.test(path)) return '\t'
  const first = /^( +)\S/m.exec(text)
  return first?.[1].length === 2 ? '  ' : '    '
}

const colours = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword], color: 'var(--t-k)' },
  { tag: [t.string, t.special(t.string), t.regexp], color: 'var(--t-s)' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'var(--t-n)' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: 'var(--t-f)' },
  { tag: [t.typeName, t.className, t.namespace], color: 'var(--t-f)', fontStyle: 'italic' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: 'var(--muted)', fontStyle: 'italic' },
  { tag: [t.heading, t.strong], fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.link, color: 'var(--t-f)', textDecoration: 'underline' },
  { tag: t.invalid, color: 'var(--wrong)' },
])

const look = EditorView.theme({
  '&': { color: 'var(--fg)', backgroundColor: 'var(--card)', fontSize: '.9rem', minHeight: '260px', maxHeight: '60vh' },
  '&.cm-focused': { outline: 'none', boxShadow: 'inset 0 0 0 2px var(--accent-soft)' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.6' },
  '.cm-content': { padding: '10px 0', caretColor: 'var(--accent)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'color-mix(in srgb, var(--accent) 28%, transparent) !important' },
  '.cm-gutters': { backgroundColor: 'var(--card)', color: 'var(--muted)', border: 'none', borderRight: '1px solid var(--line)' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--fg) 4%, transparent)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--fg)' },
  '.cm-matchingBracket': { backgroundColor: 'color-mix(in srgb, var(--right) 25%, transparent)', outline: 'none' },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--wrong) 30%, transparent)' },
  '.cm-tooltip': { backgroundColor: 'var(--soft)', color: 'var(--fg)', border: '1px solid var(--line)', borderRadius: '8px' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' },
  '.cm-panels': { backgroundColor: 'var(--soft)', color: 'var(--fg)', borderColor: 'var(--line)' },
  '.cm-panel input, .cm-panel button': { font: 'inherit', fontSize: '.85rem' },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--soft)', border: '1px solid var(--line)', color: 'var(--muted)' },
})

window.TeachMeEditor = {
  create(parent, { onChange, onSave }) {
    const make = (text, path, canEdit) => EditorState.create({
      doc: text,
      extensions: [
        basicSetup,
        keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => { onSave(); return true } }, indentWithTab]),
        indentUnit.of(unitFor(path, text)),
        EditorState.tabSize.of(4),
        languageFor(path),
        EditorState.languageData.of(() => [{ autocomplete: completeAnyWord }]),
        lintGutter(),
        syntaxHighlighting(colours),
        look,
        EditorView.cspNonce.of(document.querySelector('meta[name=style-nonce]')?.content ?? ''),
        EditorView.editable.of(canEdit),
        EditorState.readOnly.of(!canEdit),
        EditorView.updateListener.of(u => { if (u.docChanged) onChange() }),
        EditorView.contentAttributes.of({ 'aria-label': path ? `Contents of ${path}` : 'File contents' }),
      ],
    })
    const view = new EditorView({ parent, state: make('', '', false) })
    return {
      // A new file gets a new state: its own undo history and language
      open(text, path) { view.setState(make(text, path, true)) },
      close() { view.setState(make('', '', false)) },
      get value() { return view.state.doc.toString() },
      // Replace the text in place (a command changed the file), keeping undo
      replace(text) { view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }) },
      goTo(n) {
        const line = view.state.doc.line(Math.min(Math.max(n, 1), view.state.doc.lines))
        view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
        view.focus()
      },
      // Errors from the last command, underlined on their lines with the message on hover
      mark(errors) {
        const doc = view.state.doc
        view.dispatch(setDiagnostics(view.state, errors.filter(e => e.line >= 1 && e.line <= doc.lines).map(e => {
          const line = doc.line(e.line)
          return { from: line.from + (line.text.length - line.text.trimStart().length), to: line.to, severity: 'error', message: e.message }
        })))
      },
    }
  },
}
