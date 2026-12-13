// Turns the worker's snapshot into the groups of rows each page shows. No DOM, so tests can run it.
import type {
  AgentModel,
  AgentScopeId,
  BotSnapshot,
  CliId,
  ExtensionItem,
  HubSnapshot,
  InstructionItem,
  JsonValue,
  ScopeId,
  Shown,
  SkillItem,
  SkillTreeNode
} from '../protocol.ts'
import type { IconName } from './dom.ts'

export type Page =
  | { kind: 'file'; title: string; path: string; redact?: boolean }
  | { kind: 'skill'; title: string; skill: SkillItem }
  | { kind: 'folder'; title: string; nodes: SkillTreeNode[] }
  | { kind: 'built-in'; title: string; scope: AgentScopeId }
  | { kind: 'extension'; title: string; item: ExtensionItem; scope: ScopeId }
  | { kind: 'bot'; title: string; id: string }
  | { kind: 'memory'; title: string; folder: string; path: string }
  | { kind: 'settings'; title: string; cli: CliId; query?: string }
  | { kind: 'settings-group'; title: string; cli: CliId }
  | { kind: 'setting'; title: string; cli: CliId; id: string }
  | { kind: 'unknown-setting'; title: string; cli: CliId; path: string[]; reason: string }

/** Where a control saves the picked value. */
export type Change =
  | { kind: 'setting'; cli: CliId; path: string[]; shown: Shown }
  | { kind: 'bot'; folder: string; field: 'model' | 'effort' }
  | { kind: 'use'; target: { kind: 'plugin' | 'mcp' | 'skill'; cli: CliId; name: string } }

export type Choice = { label: string; value: JsonValue | undefined; description?: string }

/** A switch has two choices, on first; a select has any number. */
export type Control = { choices: Choice[]; change: Change } & (
  | { kind: 'switch'; on: boolean }
  | { kind: 'select'; selected: number }
)

export type Row = {
  icon?: IconName
  title: string
  value?: string
  muted?: boolean
  /** Pressing the row opens this page. */
  page?: Page
  /** Shown at the end of the row instead of the value. */
  control?: Control
  /** Tooltip, when the title is not the real name. */
  hint?: string
  /** The person set this one. */
  changed?: boolean
}
export type Group = { title: string; rows: Row[] }

export const SCOPE_LABELS: Record<ScopeId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'AGY',
  shared: 'Shared',
  bots: 'Bots'
}
const AGENT_SCOPES: AgentScopeId[] = ['claude', 'codex', 'agy', 'shared']

export function visibleScopes(snapshot: HubSnapshot): ScopeId[] {
  return snapshot.showOrcaBots ? [...AGENT_SCOPES, 'bots'] : AGENT_SCOPES
}

export function formatSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`
}

/** Groups without rows are left out everywhere. */
function groups(...list: [title: string, rows: Row[]][]): Group[] {
  return list.filter(([, rows]) => rows.length > 0).map(([title, rows]) => ({ title, rows }))
}

// Rows

function fileIcon(item: InstructionItem): IconName {
  if (item.isMarkdown) return 'file'
  if (item.category === 'hook') return 'zap'
  if (item.category === 'script') return 'terminal'
  return item.category === 'rule' ? 'file' : 'settings'
}

function fileRow(item: InstructionItem): Row {
  const value = {
    present: formatSize(item.sizeBytes),
    empty: 'Empty',
    missing: 'Not set',
    error: 'Unreadable'
  }[item.status]
  const page: Page = { kind: 'file', title: item.title, path: item.path, redact: item.sensitive }
  return { icon: fileIcon(item), title: item.title, value, page }
}

function skillRow(skill: SkillItem, value?: string): Row {
  const page: Page = { kind: 'skill', title: skill.name, skill }
  return { icon: 'package', title: skill.name, value, page }
}

const CLIS: readonly string[] = ['claude', 'codex', 'agy'] satisfies CliId[]
const isCli = (scope: ScopeId): scope is CliId => CLIS.includes(scope)

const ON_OFF: Choice[] = [
  { label: 'On', value: 'on' },
  { label: 'Off', value: 'off' }
]

function extensionControl(item: ExtensionItem, scope: ScopeId): Control | undefined {
  // Only Codex has an on/off setting for its MCP servers.
  if (!isCli(scope) || (item.kind === 'mcp' && scope !== 'codex')) return undefined
  const target = { kind: item.kind, cli: scope, name: item.name }
  return { kind: 'switch', on: item.enabled, choices: ON_OFF, change: { kind: 'use', target } }
}

function extensionRow(item: ExtensionItem, scope: ScopeId): Row {
  // Plugin keys read `name@marketplace`; the plugin's own page shows the marketplace.
  const title = item.kind === 'plugin' ? item.name.replace(/(.)@.*$/, '$1') : item.name
  return {
    icon: item.kind === 'mcp' ? 'plug' : 'blocks',
    title,
    value: item.enabled ? 'On' : 'Off',
    muted: !item.enabled,
    page: { kind: 'extension', title, item, scope },
    control: extensionControl(item, scope)
  }
}

function botRow(bot: BotSnapshot): Row {
  const page: Page = { kind: 'bot', title: bot.name, id: bot.id }
  return { icon: 'bot', title: bot.name, value: bot.orca?.project?.name, muted: bot.leftover, page }
}

/** SKILL.md first, then the other files, then folders. */
export function nodeRows(nodes: readonly SkillTreeNode[]): Row[] {
  const files = nodes.filter((n) => n.kind === 'file')
  const folders = nodes.filter((n) => n.kind === 'dir')
  return [
    ...files.map((n): Row => {
      const page: Page = { kind: 'file', title: n.label, path: n.path }
      return { icon: 'file', title: n.label, value: n.description, page }
    }),
    ...folders.map((n): Row => {
      const children = n.children ?? []
      const count = countFiles(children)
      const page: Page = { kind: 'folder', title: n.label, nodes: children }
      return { icon: 'folder', title: n.label, value: `${count} ${count === 1 ? 'file' : 'files'}`, page }
    })
  ]
}

function countFiles(nodes: readonly SkillTreeNode[]): number {
  return nodes.reduce((n, node) => n + (node.kind === 'file' ? 1 : countFiles(node.children ?? [])), 0)
}

// Pages

/** Which agents have a custom skill, as the short text at the end of its row. */
function skillReach(snapshot: HubSnapshot, name: string): string {
  const row = snapshot.skillMatrix.find((r) => r.name === name)
  const scopes = row ? AGENT_SCOPES.filter((scope) => row[scope] !== 'missing') : []
  if (scopes.length === 1) return `${SCOPE_LABELS[scopes[0]]} only`
  if ((['claude', 'codex', 'agy'] as const).every((s) => scopes.includes(s))) return 'All agents'
  return scopes.map((s) => SCOPE_LABELS[s]).join(', ')
}

export function scopeGroups(snapshot: HubSnapshot, id: ScopeId): Group[] {
  if (id === 'bots') {
    return groups(
      ['Bots', snapshot.bots.filter((b) => !b.leftover).map(botRow)],
      ['Left over from deleted bots', snapshot.bots.filter((b) => b.leftover).map(botRow)]
    )
  }
  const scope = snapshot.scopes[id]
  if (!scope.exists) return []
  const isInstruction = (i: InstructionItem) => i.isMarkdown || i.category === 'rule'
  const skills = scope.customSkills.map((s) => skillRow(s, skillReach(snapshot, s.name)))
  if (scope.systemSkills.length > 0) {
    const page: Page = { kind: 'built-in', title: 'Built-in', scope: id }
    skills.push({ icon: 'layers', title: 'Built-in', value: String(scope.systemSkills.length), page })
  }
  const config = [...scope.configFiles, ...scope.instructions.filter((i) => !isInstruction(i))]
  const settings: Row[] = isCli(id)
    ? [{ icon: 'settings', title: 'All settings', page: { kind: 'settings', title: 'Settings', cli: id } }]
    : []
  return groups(
    ['Settings', settings],
    ['Instructions', scope.instructions.filter(isInstruction).map(fileRow)],
    ['Skills', skills],
    ['MCP', scope.extensions.filter((e) => e.kind === 'mcp').map((e) => extensionRow(e, id))],
    ['Plugins', scope.extensions.filter((e) => e.kind === 'plugin').map((e) => extensionRow(e, id))],
    ['Config', config.filter((i) => i.status !== 'missing').map(fileRow)]
  )
}

const AGENT_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'AGY' }

/** A picker over values Orca cannot clear again, so "Not set" shows only until one is picked. */
function botControl(folder: string, field: 'model' | 'effort', value: string | null, offered: Choice[]): Control | undefined {
  if (offered.length === 0) return undefined
  const known = offered.some((c) => c.value === value)
  const current: Choice = value === null ? { label: 'Not set', value: undefined } : { label: value, value }
  const choices = known ? offered : [current, ...offered]
  return {
    kind: 'select',
    selected: Math.max(0, choices.findIndex((c) => c.value === (value ?? undefined))),
    choices,
    change: { kind: 'bot', folder, field }
  }
}

/** `models` arrives later than the rest of the page; the rows are plain text until then. */
export function botGroups(snapshot: HubSnapshot, id: string, models: AgentModel[] = []): Group[] {
  const bot = snapshot.bots.find((b) => b.id === id)
  if (!bot) return []
  const { orca } = bot
  const files = bot.docs.map((doc): Row => {
    const row = fileRow(doc)
    const isMemory = orca && doc.title === 'MEMORY.md' && doc.status === 'present'
    return isMemory ? { ...row, page: { kind: 'memory', title: doc.title, folder: id, path: doc.path } } : row
  })
  const about: Row[] = []
  if (orca) {
    const model = models.find((m) => m.id === orca.model)
    const efforts = model ? model.efforts : [...new Set(models.flatMap((m) => m.efforts))]
    about.push(
      { icon: 'folder', title: 'Project', value: orca.project?.name ?? 'None', hint: orca.project?.path ?? undefined },
      { icon: 'bot', title: 'Agent', value: AGENT_NAMES[orca.agent] ?? orca.agent },
      {
        icon: 'layers',
        title: 'Model',
        value: orca.model ?? 'Not set',
        control: botControl(id, 'model', orca.model, models.map((m) => ({ label: m.name, value: m.id })))
      },
      {
        icon: 'zap',
        title: 'Effort',
        value: orca.effort ?? 'Not set',
        control: botControl(id, 'effort', orca.effort, efforts.map((e) => ({ label: e, value: e })))
      },
      { icon: 'info', title: 'Status', value: orca.paused ? 'Paused' : 'Active' }
    )
  }
  const workspaces = (orca?.workspaces ?? []).map((w): Row => ({ icon: 'folder', title: w.name, value: w.path }))
  return groups(['Bot', about], ['Workspaces', workspaces], ['Files', files], ['Skills', bot.skills.map((s) => skillRow(s))])
}

/** The facts in a MEMORY.md, one per list line. */
export function memoryFacts(text: string): string[] {
  return text.split(/\r?\n/).flatMap((line) => /^- (.*\S)\s*$/.exec(line)?.[1] ?? [])
}

export function builtInGroups(snapshot: HubSnapshot, scope: AgentScopeId): Group[] {
  const from = (s: SkillItem) =>
    s.origin === 'orca' ? 'Orca' : s.origin === 'cloud-synced' ? 'claude.ai' : undefined
  return groups(['Skills', snapshot.scopes[scope].systemSkills.map((s) => skillRow(s, from(s)))])
}

const CLAUDE_USES: Choice[] = [
  { label: 'On', value: 'on' },
  { label: 'Name only', value: 'name-only' },
  { label: 'Only when I ask', value: 'user-invocable-only' },
  { label: 'Off', value: 'off' }
]

function skillUse(snapshot: HubSnapshot, opened: SkillItem): Row[] {
  const { scope } = opened
  if (scope === 'bots' || !isCli(scope)) return []
  const { customSkills, systemSkills } = snapshot.scopes[scope]
  const skill = [...customSkills, ...systemSkills].find((s) => s.id === opened.id)
  if (!skill?.use) return []
  const change = (name: string): Change => ({ kind: 'use', target: { kind: 'skill', cli: scope, name } })
  const control: Control =
    scope === 'claude'
      ? {
          kind: 'select',
          selected: Math.max(0, CLAUDE_USES.findIndex((c) => c.value === skill.use)),
          choices: CLAUDE_USES,
          change: change(skill.name)
        }
      : { kind: 'switch', on: skill.use !== 'off', choices: ON_OFF, change: change(skill.skillMdPath ?? skill.path) }
  return [{ icon: 'info', title: 'Use', control }]
}

export function skillGroups(
  snapshot: HubSnapshot,
  skill: SkillItem,
  nodes: readonly SkillTreeNode[]
): Group[] {
  const isCustom = skill.origin === 'custom' || skill.origin === 'linked-shared'
  const row = isCustom ? snapshot.skillMatrix.find((r) => r.name === skill.name) : undefined
  const reach = row
    ? AGENT_SCOPES.map(
        (scope): Row => ({
          icon: scope === 'shared' ? 'folder' : 'bot',
          title: SCOPE_LABELS[scope],
          value: { real: 'Yes', linked: 'Linked', missing: 'No' }[row[scope]],
          muted: row[scope] === 'missing'
        })
      )
    : []
  return groups(['Skill', skillUse(snapshot, skill)], ['Available in', reach], ['Files', nodeRows(nodes)])
}

export function extensionGroups(snapshot: HubSnapshot, opened: ExtensionItem, scope: ScopeId): Group[] {
  const current = scope === 'bots' ? undefined : snapshot.scopes[scope].extensions.find((e) => e.id === opened.id)
  const item = current ?? opened
  const rows: Row[] = [
    { icon: 'info', title: 'Enabled', value: item.enabled ? 'On' : 'Off', control: extensionControl(item, scope) }
  ]
  if (item.kind === 'mcp') {
    const isUrl = /^https?:/.test(item.detail)
    rows.push({ icon: 'terminal', title: isUrl ? 'URL' : 'Command', value: item.detail })
  } else {
    const marketplace = /.@(.+)$/.exec(item.name)?.[1]
    if (marketplace) rows.push({ icon: 'package', title: 'Source', value: marketplace })
    const version = /^v(\S+)/.exec(item.detail)?.[1]
    if (version) rows.push({ icon: 'layers', title: 'Version', value: version })
  }
  const file = item.sourcePath.split(/[\\/]/).pop() ?? item.sourcePath
  const page: Page = { kind: 'file', title: file, path: item.sourcePath, redact: true }
  return groups(
    [item.kind === 'mcp' ? 'MCP server' : 'Plugin', rows],
    ['Defined in', [{ icon: 'settings', title: file, page }]]
  )
}

/** Matches across every tab, one group per tab. */
export function searchGroups(snapshot: HubSnapshot, query: string): Group[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  const matches = (row: Row) => {
    const description = row.page?.kind === 'skill' ? row.page.skill.description : ''
    return `${row.title} ${description}`.toLowerCase().includes(needle)
  }
  return groups(
    ...visibleScopes(snapshot).map((id): [string, Row[]] => {
      const listed = scopeGroups(snapshot, id).flatMap((g) => g.rows)
      const nested =
        id === 'bots'
          ? snapshot.bots.flatMap((bot) => [
              ...bot.docs.map((d) => ({ ...fileRow(d), value: bot.name })),
              ...bot.skills.map((s) => skillRow(s, bot.name))
            ])
          : snapshot.scopes[id].systemSkills.map((s) => skillRow(s, 'Built-in'))
      const rows = [...listed.filter((r) => r.page?.kind !== 'built-in'), ...nested]
      return [SCOPE_LABELS[id], rows.filter(matches)]
    })
  )
}
