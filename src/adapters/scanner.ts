import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type {
  AgentScopeId,
  AgentScopeSnapshot,
  BotSnapshot,
  ExtensionItem,
  FilePreviewResult,
  HubSnapshot,
  InstructionItem,
  SkillFilesResult,
  SkillItem,
  SkillMatrixRow,
  SkillOrigin,
  SkillTreeNode
} from '../protocol.ts'
import {
  detectLanguage,
  isBlockedSecretFile,
  isSensitiveConfigFile,
  parseFrontmatter,
  truncateForPreview
} from './sanitize.ts'
import { readablePath } from '../paths.ts'
import { hideInSource, type Hidden } from '../settings/secrets.ts'
import { parse as parseToml } from '../vendor/smol-toml.js'

export const KNOWN_ORCA_SKILLS = new Set([
  'orca-cli',
  'orca-computer-use',
  'orchestration',
  'orca-plugin-authoring',
  'orca-jira',
  'orca-linear'
])

export function resolveHomeDir(homeOverride?: string): string {
  const trimmed = homeOverride?.trim()
  return trimmed && trimmed.length > 0 ? path.resolve(trimmed) : os.homedir()
}

/** MCP URLs can carry an API key in the query string or user info; never send those to the panel. */
function withoutQuery(url: string | undefined): string | undefined {
  return url?.replace(/[?#].*$/, '').replace(/\/\/[^/@]*@/, '//')
}

async function existsDir(dirPath: string): Promise<boolean> {
  try {
    const st = await fs.stat(dirPath)
    return st.isDirectory()
  } catch {
    return false
  }
}

async function safeReadJson<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    const trimmed = raw.replace(/^\uFEFF/, '').trim()
    if (!trimmed) return null
    return JSON.parse(trimmed) as T
  } catch {
    return null
  }
}

/** Size and state only: what a file says is read when its page opens. */
async function inspectInstructionFile(params: {
  id: string
  scope: AgentScopeId | 'bots'
  title: string
  category: InstructionItem['category']
  filePath: string
  sensitive?: boolean
}): Promise<InstructionItem> {
  const { language, isMarkdown } = detectLanguage(params.filePath)
  const stats = await fs.stat(params.filePath).catch(() => null)
  const found = stats?.isFile() ? stats : null
  return {
    id: params.id,
    scope: params.scope,
    title: params.title,
    category: params.category,
    path: params.filePath,
    status: !found ? 'missing' : found.size === 0 ? 'empty' : 'present',
    sizeBytes: found?.size ?? 0,
    updatedAt: found ? Math.round(found.mtimeMs) : null,
    language,
    isMarkdown,
    ...(params.sensitive ? { sensitive: true } : {})
  }
}

/** What a folder entry is; a link counts as what it leads to. */
async function kindOf(folder: string, entry: { name: string; isDirectory(): boolean; isFile(): boolean }): Promise<'dir' | 'file' | null> {
  if (entry.isDirectory()) return 'dir'
  if (entry.isFile()) return 'file'
  const stats = await fs.stat(path.join(folder, entry.name)).catch(() => null)
  return stats?.isDirectory() ? 'dir' : stats?.isFile() ? 'file' : null
}

async function countFilesRecursive(homeDir: string, dirPath: string, depth = 0): Promise<number> {
  if (depth > 4) return 0
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true })
    let count = 0
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '__pycache__') {
        continue
      }
      const full = path.join(dirPath, entry.name)
      if (!(await readablePath(homeDir, full))) continue
      const kind = await kindOf(dirPath, entry)
      if (kind === 'dir') count += await countFilesRecursive(homeDir, full, depth + 1)
      else if (kind === 'file') count += 1
    }
    return count
  } catch {
    return 0
  }
}

async function inspectSkillDir(params: {
  homeDir: string
  dirPath: string
  scope: AgentScopeId | 'bots'
  sharedSkillsRoot: string
  forcedOrigin?: SkillOrigin
  orcaDigestNames?: Set<string>
  botName?: string
}): Promise<SkillItem | null> {
  try {
    const st = await fs.stat(params.dirPath)
    if (!st.isDirectory()) return null
  } catch {
    return null
  }

  const folderName = path.basename(params.dirPath)
  let realPath = params.dirPath
  try {
    realPath = await fs.realpath(params.dirPath)
  } catch {
    // Keep original path
  }

  const normDir = path.resolve(params.dirPath).toLowerCase()
  const normReal = path.resolve(realPath).toLowerCase()
  const normShared = path.resolve(params.sharedSkillsRoot).toLowerCase()
  const isLinked = normDir !== normReal
  const resolvesToShared =
    isLinked && (normReal === normShared || normReal.startsWith(`${normShared}${path.sep}`))

  const skillMdCandidate = path.join(params.dirPath, 'SKILL.md')
  let skillMdPath: string | null = null
  let name = folderName
  let description = ''
  let updatedAt: number | null = null

  try {
    const mdStat = await fs.stat(skillMdCandidate)
    if (mdStat.isFile() && (await readablePath(params.homeDir, skillMdCandidate))) {
      skillMdPath = skillMdCandidate
      updatedAt = Math.round(mdStat.mtimeMs)
      const raw = await fs.readFile(skillMdCandidate, 'utf8')
      const fm = parseFrontmatter(raw)
      if (fm.name) name = fm.name
      description = fm.description || fm.bodySummary || ''
    }
  } catch {
    try {
      const dirStat = await fs.stat(params.dirPath)
      updatedAt = Math.round(dirStat.mtimeMs)
    } catch {
      updatedAt = null
    }
  }

  let origin: SkillOrigin = params.forcedOrigin ?? 'custom'
  if (!params.forcedOrigin) {
    const isOrca = KNOWN_ORCA_SKILLS.has(folderName) || Boolean(params.orcaDigestNames?.has(folderName))
    if (isOrca) {
      origin = 'orca'
    } else if (resolvesToShared) {
      origin = 'linked-shared'
    } else {
      origin = 'custom'
    }
  }

  const fileCount = await countFilesRecursive(params.homeDir, params.dirPath)
  return {
    id: `${params.scope}:${params.botName ? `${params.botName}:` : ''}${origin}:${folderName}`,
    name,
    scope: params.scope,
    origin,
    path: params.dirPath,
    realPath,
    isLinked,
    description: description || 'No description in SKILL.md',
    fileCount,
    updatedAt,
    skillMdPath,
    ...(params.botName ? { botName: params.botName } : {})
  }
}

async function scanSharedScope(homeDir: string): Promise<{
  snapshot: AgentScopeSnapshot
  orcaDigestNames: Set<string>
}> {
  const rootPath = path.join(homeDir, '.agents')
  const exists = await existsDir(rootPath)
  const sharedSkillsRoot = path.join(rootPath, 'skills')
  const orcaDigestNames = new Set<string>()

  try {
    const digestEntries = await fs.readdir(path.join(rootPath, '.orca-skill-digests'), {
      withFileTypes: true
    })
    for (const d of digestEntries) {
      if (d.isDirectory()) orcaDigestNames.add(d.name)
    }
  } catch {
    // Optional directory
  }

  const customSkills: SkillItem[] = []
  const systemSkills: SkillItem[] = []

  if (await existsDir(sharedSkillsRoot)) {
    const entries = await fs.readdir(sharedSkillsRoot, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const item = await inspectSkillDir({
        homeDir,
        dirPath: path.join(sharedSkillsRoot, entry.name),
        scope: 'shared',
        sharedSkillsRoot,
        orcaDigestNames
      })
      if (!item) continue
      if (item.origin === 'orca') systemSkills.push(item)
      else customSkills.push(item)
    }
  }

  const instructions: InstructionItem[] = []
  const hooksDir = path.join(rootPath, 'hooks')
  if (await existsDir(hooksDir)) {
    const hookEntries = await fs.readdir(hooksDir, { withFileTypes: true })
    for (const entry of hookEntries) {
      if ((await kindOf(hooksDir, entry)) !== 'file') continue
      instructions.push(
        await inspectInstructionFile({
          id: `shared:hook:${entry.name}`,
          scope: 'shared',
          title: entry.name,
          category: 'hook',
          filePath: path.join(hooksDir, entry.name)
        })
      )
    }
  }

  return {
    orcaDigestNames,
    snapshot: {
      id: 'shared',
      label: 'Shared (.agents)',
      rootPath,
      exists,
      instructions,
      customSkills: customSkills.sort((a, b) => a.name.localeCompare(b.name)),
      systemSkills: systemSkills.sort((a, b) => a.name.localeCompare(b.name)),
      extensions: [],
      configFiles: []
    }
  }
}

async function scanClaudeScope(
  homeDir: string,
  sharedSkillsRoot: string,
  orcaDigestNames: Set<string>
): Promise<AgentScopeSnapshot> {
  const rootPath = path.join(homeDir, '.claude')
  const exists = await existsDir(rootPath)

  const instructions: InstructionItem[] = [
    await inspectInstructionFile({
      id: 'claude:CLAUDE.md',
      scope: 'claude',
      title: 'CLAUDE.md',
      category: 'instruction',
      filePath: path.join(rootPath, 'CLAUDE.md')
    })
  ]

  const orcaCtx = await inspectInstructionFile({
    id: 'claude:orca-context.md',
    scope: 'claude',
    title: 'orca-context.md',
    category: 'hook',
    filePath: path.join(rootPath, 'orca-context.md')
  })
  if (orcaCtx.status !== 'missing') instructions.push(orcaCtx)

  const scriptsDir = path.join(rootPath, 'scripts')
  if (await existsDir(scriptsDir)) {
    const scripts = await fs.readdir(scriptsDir, { withFileTypes: true })
    for (const s of scripts) {
      if ((await kindOf(scriptsDir, s)) !== 'file') continue
      instructions.push(
        await inspectInstructionFile({
          id: `claude:script:${s.name}`,
          scope: 'claude',
          title: s.name,
          category: 'script',
          filePath: path.join(scriptsDir, s.name)
        })
      )
    }
  }

  const customSkills: SkillItem[] = []
  const systemSkills: SkillItem[] = []
  const skillsDir = path.join(rootPath, 'skills')
  if (await existsDir(skillsDir)) {
    const entries = await fs.readdir(skillsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(skillsDir, entry.name)
      if (entry.name === 'synced') {
        try {
          const buckets = await fs.readdir(full, { withFileTypes: true })
          for (const bucket of buckets) {
            if (!bucket.isDirectory() || bucket.name.startsWith('.')) continue
            const bucketPath = path.join(full, bucket.name)
            const syncedSkills = await fs.readdir(bucketPath, { withFileTypes: true })
            for (const sk of syncedSkills) {
              if (!sk.isDirectory() || sk.name.startsWith('.')) continue
              const item = await inspectSkillDir({
                homeDir,
                dirPath: path.join(bucketPath, sk.name),
                scope: 'claude',
                sharedSkillsRoot,
                forcedOrigin: 'cloud-synced'
              })
              if (item) systemSkills.push(item)
            }
          }
        } catch {
          // Ignore unreadable synced bucket
        }
        continue
      }

      const item = await inspectSkillDir({
        homeDir,
        dirPath: full,
        scope: 'claude',
        sharedSkillsRoot,
        orcaDigestNames
      })
      if (!item) continue
      if (item.origin === 'orca' || item.origin === 'system' || item.origin === 'cloud-synced') {
        systemSkills.push(item)
      } else {
        customSkills.push(item)
      }
    }
  }

  const extensions: ExtensionItem[] = []
  const settingsPath = path.join(rootPath, 'settings.json')
  const settings = await safeReadJson<{
    enabledPlugins?: Record<string, boolean>
    skillOverrides?: Record<string, string>
  }>(settingsPath)

  // Skills synced from claude.ai are managed there, so they get no `use`.
  for (const skill of [...customSkills, ...systemSkills]) {
    if (skill.origin !== 'cloud-synced') skill.use = settings?.skillOverrides?.[skill.name] ?? 'on'
  }

  const installedPluginsPath = path.join(rootPath, 'plugins', 'installed_plugins.json')
  const installedPlugins = await safeReadJson<{
    plugins?: Record<string, { version?: string; scope?: string }[]>
  }>(installedPluginsPath)

  const seenPlugins = new Set<string>()
  if (installedPlugins?.plugins) {
    for (const [pluginKey, entries] of Object.entries(installedPlugins.plugins)) {
      seenPlugins.add(pluginKey)
      const latest = entries[0]
      const enabled = settings?.enabledPlugins?.[pluginKey] ?? true
      extensions.push({
        id: `claude:plugin:${pluginKey}`,
        name: pluginKey,
        kind: 'plugin',
        enabled,
        detail: `v${latest?.version ?? '?'} (${latest?.scope ?? 'user'})`,
        sourcePath: installedPluginsPath
      })
    }
  }
  if (settings?.enabledPlugins) {
    for (const [pluginKey, enabled] of Object.entries(settings.enabledPlugins)) {
      if (seenPlugins.has(pluginKey)) continue
      extensions.push({
        id: `claude:plugin:${pluginKey}`,
        name: pluginKey,
        kind: 'plugin',
        enabled: Boolean(enabled),
        detail: 'Configured in settings.json',
        sourcePath: settingsPath
      })
    }
  }

  const claudeJsonPath = path.join(homeDir, '.claude.json')
  const claudeJson = await safeReadJson<{
    mcpServers?: Record<string, { command?: string; url?: string; type?: string }>
  }>(claudeJsonPath)
  if (claudeJson?.mcpServers) {
    for (const [name, server] of Object.entries(claudeJson.mcpServers)) {
      extensions.push({
        id: `claude:mcp:${name}`,
        name,
        kind: 'mcp',
        enabled: true,
        detail: withoutQuery(server.url) ?? server.command ?? server.type ?? 'MCP server',
        sourcePath: claudeJsonPath
      })
    }
  }

  const configFiles: InstructionItem[] = [
    await inspectInstructionFile({
      id: 'claude:settings.json',
      scope: 'claude',
      title: 'settings.json',
      category: 'config',
      filePath: settingsPath,
      sensitive: true
    })
  ]

  const keybindings = await inspectInstructionFile({
    id: 'claude:keybindings.json',
    scope: 'claude',
    title: 'keybindings.json',
    category: 'config',
    filePath: path.join(rootPath, 'keybindings.json')
  })
  if (keybindings.status !== 'missing') configFiles.push(keybindings)

  return {
    id: 'claude',
    label: 'Claude Code',
    rootPath,
    exists,
    instructions,
    customSkills: customSkills.sort((a, b) => a.name.localeCompare(b.name)),
    systemSkills: systemSkills.sort((a, b) => a.name.localeCompare(b.name)),
    extensions,
    configFiles
  }
}

type CodexConfig = {
  mcps: { name: string; enabled: boolean; detail: string }[]
  plugins: { name: string; enabled: boolean }[]
  skills: { path?: string; enabled?: boolean }[]
}

const asTable = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

function readCodexConfig(raw: string): CodexConfig {
  const config = asTable(parseToml(raw.replace(/^\uFEFF/, '')))
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
  const skills = asTable(config.skills).config
  return {
    mcps: Object.entries(asTable(config.mcp_servers)).map(([name, value]) => {
      const server = asTable(value)
      const command = text(server.command)
      return {
        name,
        enabled: server.enabled !== false,
        detail: withoutQuery(text(server.url)) ?? (command ? path.basename(command) : 'Configured in config.toml')
      }
    }),
    plugins: Object.entries(asTable(config.plugins))
      .filter(([name]) => name !== '_default')
      .map(([name, value]) => ({ name, enabled: asTable(value).enabled !== false })),
    skills: (Array.isArray(skills) ? skills : []).map((value) => {
      const skill = asTable(value)
      return { path: text(skill.path), enabled: skill.enabled !== false }
    })
  }
}

async function scanCodexScope(
  homeDir: string,
  sharedSkillsRoot: string,
  orcaDigestNames: Set<string>
): Promise<AgentScopeSnapshot> {
  const rootPath = path.join(homeDir, '.codex')
  const exists = await existsDir(rootPath)

  const instructions: InstructionItem[] = [
    await inspectInstructionFile({
      id: 'codex:AGENTS.md',
      scope: 'codex',
      title: 'AGENTS.md',
      category: 'instruction',
      filePath: path.join(rootPath, 'AGENTS.md')
    })
  ]

  const rulesDir = path.join(rootPath, 'rules')
  const extensions: ExtensionItem[] = []
  if (await existsDir(rulesDir)) {
    const ruleEntries = await fs.readdir(rulesDir, { withFileTypes: true })
    for (const r of ruleEntries) {
      if ((await kindOf(rulesDir, r)) !== 'file') continue
      instructions.push(
        await inspectInstructionFile({
          id: `codex:rule:${r.name}`,
          scope: 'codex',
          title: r.name,
          category: 'rule',
          filePath: path.join(rulesDir, r.name)
        })
      )
    }
  }

  const hooksFile = await inspectInstructionFile({
    id: 'codex:hooks.json',
    scope: 'codex',
    title: 'hooks.json',
    category: 'hook',
    filePath: path.join(rootPath, 'hooks.json')
  })
  if (hooksFile.status !== 'missing') instructions.push(hooksFile)

  const customSkills: SkillItem[] = []
  const systemSkills: SkillItem[] = []
  const skillsDir = path.join(rootPath, 'skills')
  if (await existsDir(skillsDir)) {
    const entries = await fs.readdir(skillsDir, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(skillsDir, entry.name)
      if (entry.name === '.system' && entry.isDirectory()) {
        const sysEntries = await fs.readdir(full, { withFileTypes: true })
        for (const sk of sysEntries) {
          if (!sk.isDirectory() || sk.name.startsWith('.')) continue
          const item = await inspectSkillDir({
            homeDir,
            dirPath: path.join(full, sk.name),
            scope: 'codex',
            sharedSkillsRoot,
            forcedOrigin: 'system'
          })
          if (item) systemSkills.push(item)
        }
        continue
      }
      if (entry.name.startsWith('.')) continue
      const item = await inspectSkillDir({
        homeDir,
        dirPath: full,
        scope: 'codex',
        sharedSkillsRoot,
        orcaDigestNames
      })
      if (!item) continue
      if (item.origin === 'orca' || item.origin === 'system') systemSkills.push(item)
      else customSkills.push(item)
    }
  }

  const configTomlPath = path.join(rootPath, 'config.toml')
  let parsedToml: CodexConfig = {
    mcps: [],
    plugins: [],
    skills: []
  }
  try {
    const raw = await fs.readFile(configTomlPath, 'utf8')
    parsedToml = readCodexConfig(raw)
  } catch {
    // Missing or unreadable config.toml
  }

  // Codex stores the real path of a skill that is a link.
  const off = new Set<string>()
  for (const { path: file, enabled } of parsedToml.skills) {
    if (file && enabled === false) off.add((await fs.realpath(file).catch(() => path.resolve(file))).toLowerCase())
  }
  for (const skill of [...customSkills, ...systemSkills]) {
    if (!skill.skillMdPath) continue
    const real = await fs.realpath(skill.skillMdPath).catch(() => skill.path)
    skill.use = off.has(real.toLowerCase()) ? 'off' : 'on'
  }

  for (const mcp of parsedToml.mcps) {
    extensions.push({
      id: `codex:mcp:${mcp.name}`,
      name: mcp.name,
      kind: 'mcp',
      enabled: mcp.enabled,
      detail: mcp.detail,
      sourcePath: configTomlPath
    })
  }
  for (const plugin of parsedToml.plugins) {
    extensions.push({
      id: `codex:plugin:${plugin.name}`,
      name: plugin.name,
      kind: 'plugin',
      enabled: plugin.enabled,
      detail: plugin.enabled ? 'Enabled in config.toml' : 'Disabled in config.toml',
      sourcePath: configTomlPath
    })
  }

  const configFiles: InstructionItem[] = [
    await inspectInstructionFile({
      id: 'codex:config.toml',
      scope: 'codex',
      title: 'config.toml',
      category: 'config',
      filePath: configTomlPath,
      sensitive: true
    })
  ]

  return {
    id: 'codex',
    label: 'Codex / ChatGPT',
    rootPath,
    exists,
    instructions,
    customSkills: customSkills.sort((a, b) => a.name.localeCompare(b.name)),
    systemSkills: systemSkills.sort((a, b) => a.name.localeCompare(b.name)),
    extensions,
    configFiles
  }
}

async function scanAgyScope(
  homeDir: string,
  sharedSkillsRoot: string,
  orcaDigestNames: Set<string>
): Promise<AgentScopeSnapshot> {
  const rootPath = path.join(homeDir, '.gemini')
  const configDir = path.join(rootPath, 'config')
  const exists = await existsDir(rootPath)

  const geminiMdRoot = path.join(rootPath, 'GEMINI.md')
  const geminiMdConfig = path.join(configDir, 'GEMINI.md')
  let primaryGeminiMd = await inspectInstructionFile({
    id: 'agy:GEMINI.md',
    scope: 'agy',
    title: 'GEMINI.md',
    category: 'instruction',
    filePath: geminiMdRoot
  })
  if (primaryGeminiMd.status === 'missing') {
    const alt = await inspectInstructionFile({
      id: 'agy:GEMINI.md',
      scope: 'agy',
      title: 'GEMINI.md',
      category: 'instruction',
      filePath: geminiMdConfig
    })
    if (alt.status !== 'missing') primaryGeminiMd = alt
  }

  const instructions: InstructionItem[] = [primaryGeminiMd]
  const hooksFile = await inspectInstructionFile({
    id: 'agy:hooks.json',
    scope: 'agy',
    title: 'hooks.json',
    category: 'hook',
    filePath: path.join(configDir, 'hooks.json')
  })
  if (hooksFile.status !== 'missing') instructions.push(hooksFile)

  const customSkills: SkillItem[] = []
  const systemSkills: SkillItem[] = []

  const userSkillsDir = path.join(configDir, 'skills')
  if (await existsDir(userSkillsDir)) {
    const entries = await fs.readdir(userSkillsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const item = await inspectSkillDir({
        homeDir,
        dirPath: path.join(userSkillsDir, entry.name),
        scope: 'agy',
        sharedSkillsRoot,
        orcaDigestNames
      })
      if (!item) continue
      if (item.origin === 'orca' || item.origin === 'system') systemSkills.push(item)
      else customSkills.push(item)
    }
  }

  const builtinSkillsDir = path.join(rootPath, 'antigravity', 'builtin', 'skills')
  if (await existsDir(builtinSkillsDir)) {
    const entries = await fs.readdir(builtinSkillsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const item = await inspectSkillDir({
        homeDir,
        dirPath: path.join(builtinSkillsDir, entry.name),
        scope: 'agy',
        sharedSkillsRoot,
        forcedOrigin: 'system'
      })
      if (item) systemSkills.push(item)
    }
  }

  const extensions: ExtensionItem[] = []
  const configJsonPath = path.join(configDir, 'config.json')
  const configJson = await safeReadJson<{
    plugins?: Record<string, { enabled?: boolean }>
  }>(configJsonPath)

  if (configJson?.plugins) {
    for (const [name, p] of Object.entries(configJson.plugins)) {
      extensions.push({
        id: `agy:plugin:${name}`,
        name,
        kind: 'plugin',
        enabled: p?.enabled !== false,
        detail: 'AGY plugin (config.json)',
        sourcePath: configJsonPath
      })
    }
  }

  const mcpConfigPath = path.join(configDir, 'mcp_config.json')
  const mcpJson = await safeReadJson<{
    mcpServers?: Record<string, { command?: string; url?: string; serverUrl?: string }>
  }>(mcpConfigPath)
  if (mcpJson?.mcpServers) {
    for (const [name, srv] of Object.entries(mcpJson.mcpServers)) {
      extensions.push({
        id: `agy:mcp:${name}`,
        name,
        kind: 'mcp',
        enabled: true,
        detail: withoutQuery(srv.url ?? srv.serverUrl) ?? srv.command ?? 'MCP server',
        sourcePath: mcpConfigPath
      })
    }
  }

  const configFiles: InstructionItem[] = [
    await inspectInstructionFile({
      id: 'agy:config.json',
      scope: 'agy',
      title: 'config.json',
      category: 'config',
      filePath: configJsonPath,
      sensitive: true
    }),
    await inspectInstructionFile({
      id: 'agy:mcp_config.json',
      scope: 'agy',
      title: 'mcp_config.json',
      category: 'config',
      filePath: mcpConfigPath,
      sensitive: true
    })
  ]

  return {
    id: 'agy',
    label: 'AGY / Gemini',
    rootPath,
    exists,
    instructions,
    customSkills: customSkills.sort((a, b) => a.name.localeCompare(b.name)),
    systemSkills: systemSkills.sort((a, b) => a.name.localeCompare(b.name)),
    extensions,
    configFiles
  }
}

async function scanOrcaBots(homeDir: string, sharedSkillsRoot: string): Promise<BotSnapshot[]> {
  const botsRoot = path.join(homeDir, '.orca', 'bots')
  if (!(await existsDir(botsRoot))) return []

  const bots: BotSnapshot[] = []
  const entries = await fs.readdir(botsRoot, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const botDir = path.join(botsRoot, entry.name)
    const docNames = ['AGENTS.md', 'CLAUDE.md', 'SOUL.md', 'MEMORY.md', 'bot.json']
    const docs: InstructionItem[] = []
    for (const docName of docNames) {
      const item = await inspectInstructionFile({
        id: `bot:${entry.name}:${docName}`,
        scope: 'bots',
        title: docName,
        category: 'bot-doc',
        filePath: path.join(botDir, docName)
      })
      if (item.status !== 'missing') docs.push(item)
    }

    const skills: SkillItem[] = []
    const botSkillsDir = path.join(botDir, 'skills')
    if (await existsDir(botSkillsDir)) {
      const skEntries = await fs.readdir(botSkillsDir, { withFileTypes: true })
      for (const sk of skEntries) {
        if (sk.name.startsWith('.')) continue
        const item = await inspectSkillDir({
          homeDir,
          dirPath: path.join(botSkillsDir, sk.name),
          scope: 'bots',
          sharedSkillsRoot,
          forcedOrigin: 'bot',
          botName: entry.name
        })
        if (item) skills.push(item)
      }
    }

    const meta = await safeReadJson<{ name?: string }>(path.join(botDir, 'bot.json'))
    bots.push({
      id: entry.name,
      name: meta?.name?.trim() || entry.name,
      rootPath: botDir,
      docs,
      skills
    })
  }
  return bots.sort((a, b) => a.name.localeCompare(b.name))
}

function buildSkillMatrix(scopes: Record<AgentScopeId, AgentScopeSnapshot>): SkillMatrixRow[] {
  const byName = new Map<string, SkillMatrixRow>()
  const scopeIds: AgentScopeId[] = ['shared', 'claude', 'codex', 'agy']

  for (const scopeId of scopeIds) {
    for (const sk of scopes[scopeId].customSkills) {
      let row = byName.get(sk.name)
      if (!row) {
        row = {
          name: sk.name,
          description: sk.description,
          shared: 'missing',
          claude: 'missing',
          codex: 'missing',
          agy: 'missing',
          primarySkillId: sk.id,
          primaryPath: sk.realPath
        }
        byName.set(sk.name, row)
      }
      row[scopeId] = sk.isLinked ? 'linked' : 'real'
      if (row.description === 'No description in SKILL.md' && sk.description) {
        row.description = sk.description
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export async function scanLocalHub(options: {
  homeOverride?: string
  showOrcaBots: boolean
}): Promise<HubSnapshot> {
  const homeDir = resolveHomeDir(options.homeOverride)
  const sharedSkillsRoot = path.join(homeDir, '.agents', 'skills')

  const { snapshot: shared, orcaDigestNames } = await scanSharedScope(homeDir)
  const [claude, codex, agy, bots] = await Promise.all([
    scanClaudeScope(homeDir, sharedSkillsRoot, orcaDigestNames),
    scanCodexScope(homeDir, sharedSkillsRoot, orcaDigestNames),
    scanAgyScope(homeDir, sharedSkillsRoot, orcaDigestNames),
    options.showOrcaBots ? scanOrcaBots(homeDir, sharedSkillsRoot) : Promise.resolve([])
  ])

  const scopes: Record<AgentScopeId, AgentScopeSnapshot> = { shared, claude, codex, agy }
  const skillMatrix = buildSkillMatrix(scopes)

  return {
    scannedAt: Date.now(),
    showOrcaBots: options.showOrcaBots,
    scopes,
    bots,
    skillMatrix,
    homeDir
  }
}

/** Text in the encodings Windows programs write; anything else shows its readable parts. */
function decodeText(bytes: Uint8Array): string {
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
  return new TextDecoder(encoding).decode(bytes)
}

export async function readSafeFilePreview(params: {
  filePath: string
  homeDir: string
  forceRedact?: boolean
  /** Filled with the secrets that were hidden. */
  found?: Hidden
}): Promise<FilePreviewResult> {
  const resolved = path.resolve(params.filePath)
  const real = await readablePath(params.homeDir, resolved)
  const title = path.basename(resolved)
  const { language, isMarkdown } = detectLanguage(resolved)

  if (!real) {
    return {
      path: resolved,
      title,
      exists: false,
      sizeBytes: 0,
      updatedAt: null,
      language,
      isMarkdown: false,
      redacted: false,
      truncated: false,
      content: '',
      error: 'Access denied: file is outside configured agent config directories.'
    }
  }

  if (isBlockedSecretFile(resolved) || isBlockedSecretFile(real)) {
    return {
      path: resolved,
      title,
      exists: true,
      sizeBytes: 0,
      updatedAt: null,
      language: 'text',
      isMarkdown: false,
      redacted: true,
      truncated: false,
      content: 'Preview blocked: this file contains credentials or authentication tokens.'
    }
  }

  try {
    const st = await fs.stat(resolved)
    if (!st.isFile()) {
      return {
        path: resolved,
        title,
        exists: false,
        sizeBytes: 0,
        updatedAt: null,
        language,
        isMarkdown: false,
        redacted: false,
        truncated: false,
        content: '',
        error: 'Target is not a file.'
      }
    }
    if (st.size === 0) {
      return {
        path: resolved,
        title,
        exists: true,
        sizeBytes: 0,
        updatedAt: Math.round(st.mtimeMs),
        language,
        isMarkdown,
        redacted: false,
        truncated: false,
        content: ''
      }
    }

    const ext = path.extname(resolved).toLowerCase()
    if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.sqlite', '.db', '.exe', '.dll'].includes(ext)) {
      return {
        path: resolved,
        title,
        exists: true,
        sizeBytes: st.size,
        updatedAt: Math.round(st.mtimeMs),
        language: 'text',
        isMarkdown: false,
        redacted: false,
        truncated: false,
        content: `Binary file (${ext}, ${Math.round(st.size / 1024)} KB) — text preview not available.`
      }
    }

    const raw = decodeText(await fs.readFile(real))
    const format = /\.json$/i.test(real) ? 'json' : /\.toml$/i.test(real) ? 'toml' : null
    const found: Hidden = params.found ?? new Map()
    let text = raw
    if (format) {
      try {
        text = hideInSource(raw, format, found)
      } catch {
        // A config that does not parse can hold a secret anywhere; other files are shown as they are.
        if (params.forceRedact || isSensitiveConfigFile(resolved) || isSensitiveConfigFile(real)) {
          throw new Error('This file has an error, so its secrets cannot be hidden. Open it in an editor.')
        }
      }
    }
    const redacted = found.size > 0
    const { content, truncated } = truncateForPreview(text)

    return {
      path: resolved,
      title,
      exists: true,
      sizeBytes: st.size,
      updatedAt: Math.round(st.mtimeMs),
      language,
      isMarkdown,
      redacted,
      truncated,
      content
    }
  } catch (err) {
    return {
      path: resolved,
      title,
      exists: false,
      sizeBytes: 0,
      updatedAt: null,
      language,
      isMarkdown: false,
      redacted: false,
      truncated: false,
      content: '',
      error: err instanceof Error ? err.message : 'Unable to read file.'
    }
  }
}

async function buildSkillTree(
  homeDir: string,
  dirPath: string,
  rootPath: string,
  depth = 0
): Promise<SkillTreeNode[]> {
  if (depth > 3) return []
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true })
    const visible: { name: string; kind: 'dir' | 'file' }[] = []
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === '__pycache__') continue
      if (!(await readablePath(homeDir, path.join(dirPath, entry.name)))) continue
      const kind = await kindOf(dirPath, entry)
      if (kind) visible.push({ name: entry.name, kind })
    }
    const sorted = visible.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
      if (a.name.toLowerCase() === 'skill.md') return -1
      if (b.name.toLowerCase() === 'skill.md') return 1
      return a.name.localeCompare(b.name)
    })

    const nodes: SkillTreeNode[] = []
    for (const entry of sorted.slice(0, 60)) {
      const full = path.join(dirPath, entry.name)
      const rel = path.relative(rootPath, full).replace(/\\/g, '/')
      if (entry.kind === 'dir') {
        const children = await buildSkillTree(homeDir, full, rootPath, depth + 1)
        nodes.push({
          key: rel,
          label: entry.name,
          description: `${children.length} items`,
          kind: 'dir',
          path: full,
          children
        })
      } else {
        let desc = ''
        try {
          const st = await fs.stat(full)
          desc = st.size >= 1024 ? `${(st.size / 1024).toFixed(1)} KB` : `${st.size} B`
        } catch {
          // ignore
        }
        nodes.push({
          key: rel,
          label: entry.name,
          description: desc,
          kind: 'file',
          path: full
        })
      }
    }
    return nodes
  } catch {
    return []
  }
}

export async function listSkillFiles(params: {
  skillPath: string
  homeDir: string
}): Promise<SkillFilesResult> {
  const resolved = path.resolve(params.skillPath)
  if (!(await readablePath(params.homeDir, resolved))) {
    return { rootPath: resolved, nodes: [], defaultFilePath: null }
  }
  const nodes = await buildSkillTree(params.homeDir, resolved, resolved)
  const skillMd = nodes.find((n) => n.kind === 'file' && n.label.toLowerCase() === 'skill.md')
  const firstFile = skillMd ?? nodes.find((n) => n.kind === 'file') ?? null
  return {
    rootPath: resolved,
    nodes,
    defaultFilePath: firstFile ? firstFile.path : null
  }
}
