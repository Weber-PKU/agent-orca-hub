import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { HubSnapshot, OrcaBot } from './protocol.ts'
import { copyToClipboard } from './clipboard.ts'
import { isInside, samePath } from './paths.ts'
import type { Hidden } from './settings/secrets.ts'
import {
  listSkillFiles,
  readSafeFilePreview,
  resolveHomeDir,
  scanLocalHub
} from './adapters/scanner.ts'
import {
  botModels,
  deleteLeftover,
  forgetFact,
  orcaDataDir,
  readOrcaBots,
  setBot,
  withOrcaBots
} from './bots.ts'
import { canEdit, saveText } from './files.ts'
import { loadSettings, saveSetting, saveSwitch, settingSecrets, suggestValues } from './settings/store.ts'

async function readPluginOptions(orca: OrcaWorkerApi): Promise<{
  showOrcaBots: boolean
  homeOverride: string
}> {
  // No fallback: guessing the home folder could change files in the wrong one.
  const all = await orca.settings.get()
  return {
    showOrcaBots: all.showOrcaBots !== false,
    homeOverride: typeof all.homeOverride === 'string' ? all.homeOverride : ''
  }
}

async function findWorkspaceForFile(
  orca: OrcaWorkerApi,
  targetPath: string
): Promise<{ workspaceId: string; relativePath: string } | null> {
  if (!orca.host.has('workspace.list')) return null
  try {
    const { workspaces } = await orca.host.call('workspace.list')
    let best: { workspaceId: string; relativePath: string; rootLen: number } | null = null
    for (const ws of workspaces) {
      if (!ws.path || !isInside(ws.path, targetPath)) continue
      const rootLen = path.resolve(ws.path).length
      if (best && rootLen <= best.rootLen) continue
      best = { workspaceId: ws.id, relativePath: path.relative(ws.path, targetPath).replace(/\\/g, '/'), rootLen }
    }
    return best ? { workspaceId: best.workspaceId, relativePath: best.relativePath } : null
  } catch {
    return null
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.log(`Agent Hub worker started (host API ${orca.api.major}.${orca.api.minor})`)

  async function scan(): Promise<HubSnapshot> {
    const opts = await readPluginOptions(orca)
    return withOrcaBots(await scanLocalHub(opts))
  }

  orca.panels.handle('hub.snapshot', async () => {
    const snapshot = await scan()
    orca.log(
      `Scanned home=${snapshot.homeDir} customSkills=${snapshot.skillMatrix.length} bots=${snapshot.bots.length}`
    )
    return snapshot
  })

  orca.panels.handle('hub.readFile', async (input) => {
    const opts = await readPluginOptions(orca)
    const homeDir = resolveHomeDir(opts.homeOverride)
    const preview = await readSafeFilePreview({
      filePath: input.path,
      homeDir,
      forceRedact: input.redact
    })
    const canOpen =
      preview.exists &&
      orca.host.has('editor.open') &&
      (await findWorkspaceForFile(orca, preview.path)) !== null
    const whole = !preview.truncated && !preview.redacted
    return { ...preview, canOpen, canEdit: whole && (await canEdit(homeDir, preview.path)) }
  })

  orca.panels.handle('hub.listSkillFiles', async (input) => {
    const opts = await readPluginOptions(orca)
    const homeDir = resolveHomeDir(opts.homeOverride)
    return listSkillFiles({
      skillPath: input.skillPath,
      homeDir
    })
  })

  /** The home folder in use. A change names the one its panel shows, and is refused for any other. */
  async function home(shown?: string): Promise<string> {
    const current = resolveHomeDir((await readPluginOptions(orca)).homeOverride)
    if (shown !== undefined && !samePath(shown, current)) {
      throw new Error('The home folder was changed in the plugin settings. Refresh first.')
    }
    return current
  }

  orca.panels.handle('settings.load', async ({ cli }) => loadSettings(await home(), cli))

  orca.panels.handle('settings.save', async ({ home: shownHome, cli, path: at, value, shown }) => {
    const settings = await saveSetting(await home(shownHome), cli, at, value, shown)
    orca.log(`${value === undefined ? 'Reset' : 'Changed'} ${cli} ${at.join('.')}`)
    return settings
  })

  orca.panels.handle('settings.suggest', async ({ cli, id }) => suggestValues(await home(), cli, id))

  orca.panels.handle('hub.switch', async ({ home: shownHome, ...target }) => {
    await saveSwitch(await home(shownHome), target)
    orca.log(`Set ${target.cli} ${target.kind} ${target.name} to ${target.value}`)
    return scan()
  })

  orca.panels.handle('hub.saveFile', async ({ home: shownHome, path: file, before, after }) => {
    await saveText(await home(shownHome), file, before, after)
    orca.log(`Saved ${file}`)
    return null
  })

  orca.panels.handle('hub.copySecret', async ({ home: shownHome, tag, path: file, cli, id }) => {
    const homeDir = await home(shownHome)
    let found: Hidden = new Map()
    if (file) await readSafeFilePreview({ filePath: file, homeDir, forceRedact: true, found })
    else if (cli && id) found = await settingSecrets(homeDir, cli, id)
    const secret = found.get(tag)
    if (secret === undefined) throw new Error('This value was changed in the meantime. Refresh first.')
    await copyToClipboard(secret)
    return null
  })

  async function findBot(folder: string): Promise<OrcaBot> {
    const dataDir = orcaDataDir(await home())
    const bot = dataDir ? (await readOrcaBots(dataDir))?.get(folder) : undefined
    if (!bot) throw new Error('Orca does not have this bot')
    return bot
  }

  orca.panels.handle('bots.models', async ({ agent }) => botModels(await home(), agent))

  orca.panels.handle('bots.set', async ({ home: shownHome, folder, ...change }) => {
    await setBot(await home(shownHome), await findBot(folder), change)
    orca.log(`Changed bot ${folder}: ${JSON.stringify(change)}`)
    return scan()
  })

  orca.panels.handle('bots.forget', async ({ home: shownHome, folder, fact }) => {
    await home(shownHome)
    await forgetFact(await findBot(folder), fact)
    orca.log(`Removed a fact from the memory of bot ${folder}`)
    return null
  })

  orca.panels.handle('bots.open', async ({ folder }) => {
    const { workspaces } = await orca.host.call('workspace.list')
    const root = path.join(await home(), '.orca', 'bots', folder)
    const workspace = workspaces.find((w) => samePath(w.path, root))
    if (!workspace) throw new Error('Orca does not list this bot')
    await orca.host.call('workspace.open', { workspaceId: workspace.id })
    return null
  })

  orca.panels.handle('bots.deleteLeftover', async ({ home: shownHome, folder }) => {
    await deleteLeftover(await home(shownHome), folder)
    orca.log(`Moved the leftover bot folder ${folder} to ~/.agent-hub/deleted`)
    return scan()
  })

  orca.panels.handle('hub.openInOrca', async (input) => {
    if (!orca.host.has('editor.open')) {
      return { opened: false, reason: 'editor.open is unavailable on this Orca version.' }
    }
    const match = await findWorkspaceForFile(orca, input.path)
    if (!match) {
      return {
        opened: false,
        reason: 'This file is outside your currently registered Orca workspaces.'
      }
    }
    try {
      await orca.host.call('editor.open', {
        workspaceId: match.workspaceId,
        path: match.relativePath
      })
      return { opened: true }
    } catch (err) {
      return {
        opened: false,
        reason: err instanceof Error ? err.message : 'Failed to open file in Orca editor.'
      }
    }
  })

  orca.commands.register('agent-orca-hub.refresh', async () => {
    const snapshot = await scan()
    orca.panels.post('hub.refreshed', { snapshot })
    return `Refreshed Agent Hub (${snapshot.skillMatrix.length} custom skills, ${snapshot.bots.length} bots)`
  })

  orca.settings.onDidChange(() => {
    scan().then(
      (snapshot) => orca.panels.post('hub.refreshed', { snapshot }),
      (error: unknown) => orca.log(`Refresh failed: ${error instanceof Error ? error.message : error}`)
    )
  })
}
