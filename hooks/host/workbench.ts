import type { EngineInterface } from 'claude-code'

import { isInside, shell } from './adapters'
import type { Os } from './adapters'

// The web page's workbench: the practice folder's files and a command box, nothing outside that folder
export type Work = { id: number; op: 'files' | 'read' | 'save' | 'run'; path?: string; text?: string; cmd?: string }
export type WorkResult = { error?: string; files?: string[]; text?: string; code?: number | null; out?: string }

const SKIP = new Set(['.git', 'node_modules', 'target', '__pycache__', '.venv', 'venv', 'dist', 'build', '.pytest_cache', '.mypy_cache'])
const MAX_FILES = 300
const MAX_TEXT = 1_000_000

async function list($: EngineInterface, dir: string, rel = '', depth = 0): Promise<string[]> {
  if (depth > 6) return []
  const out: string[] = []
  const entries = [...await $.fs.list(rel ? `${dir}/${rel}` : dir).catch(() => [])].sort((a, b) => a.name.localeCompare(b.name))
  for (const e of entries) {
    if (out.length >= MAX_FILES) break
    const path = rel ? `${rel}/${e.name}` : e.name
    if (e.kind === 'dir' && !SKIP.has(e.name)) out.push(...await list($, dir, path, depth + 1))
    if (e.kind === 'file') out.push(path)
  }
  return out.slice(0, MAX_FILES)
}

export async function doWork($: EngineInterface, dir: string | undefined, w: Work, os: Os): Promise<WorkResult> {
  if (!dir) return { error: 'This step has no practice folder.' }
  if (w.op === 'files') return { files: await list($, dir) }
  if (w.op === 'run') {
    const cmd = w.cmd?.trim()
    if (!cmd) return { error: 'Type a command first.' }
    return shell($, dir, cmd, os)
  }
  const path = w.path ?? ''
  if (!isInside(path)) return { error: `${path || 'That file'} is outside the practice folder.` }
  if (w.op === 'read') {
    const text = await $.fs.read(`${dir}/${path}`).catch(() => undefined)
    return text === undefined ? { error: `${path} is not there.` } : { text }
  }
  if ((w.text ?? '').length > MAX_TEXT) return { error: `${path} is too large to save here.` }
  await $.fs.write(`${dir}/${path}`, w.text ?? '')
  return {}
}
