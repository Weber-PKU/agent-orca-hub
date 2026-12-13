// Which files the panel may see, judged by where a path really leads.
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

const ignoresCase = os.platform() === 'win32' || os.platform() === 'darwin'

export function samePath(a: string, b: string): boolean {
  return normal(a) === normal(b)
}

function normal(file: string): string {
  const full = path.resolve(file)
  return ignoresCase ? full.toLowerCase() : full
}

/** Whether `file` is `folder` or inside it. */
export function isInside(folder: string, file: string): boolean {
  const root = normal(folder)
  const target = normal(file)
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
}

const ROOTS = ['.agents', '.claude', '.claude.json', '.codex', '.gemini', '.orca']
const SKILL_FOLDER = /^((?:\.(?:claude|codex|agents)|\.gemini\/config|\.orca\/bots\/[^/]+)\/skills\/[^/]+)(?:\/|$)/

async function realOrNull(file: string): Promise<string | null> {
  return fs.realpath(file).catch(() => null)
}

/**
 * The real path of a file the panel may read, or null. Links may lead anywhere inside the agents'
 * own folders. A skill folder that is itself a link, as people do with skills kept in a repository,
 * may be read too, but nothing in a skill can lead out of it.
 */
export async function readablePath(homeDir: string, file: string): Promise<string | null> {
  const lexical = path.resolve(file)
  const roots = ROOTS.map((name) => path.join(homeDir, name))
  if (!roots.some((root) => isInside(root, lexical))) return null
  let real = await realOrNull(lexical)
  if (!real) {
    // Not there yet: judge the folder it would be in.
    const folder = await realOrNull(path.dirname(lexical))
    if (!folder) return lexical
    real = path.join(folder, path.basename(lexical))
  }
  for (const root of roots) {
    const realRoot = await realOrNull(root)
    if (realRoot && isInside(realRoot, real)) return real
  }
  const skill = SKILL_FOLDER.exec(path.relative(homeDir, lexical).replace(/\\/g, '/'))?.[1]
  const realSkill = skill && (await realOrNull(path.join(homeDir, skill)))
  if (!realSkill || !isInside(realSkill, real)) return null
  const isSkill = await fs.stat(path.join(realSkill, 'SKILL.md')).then((s) => s.isFile(), () => false)
  return isSkill ? real : null
}
