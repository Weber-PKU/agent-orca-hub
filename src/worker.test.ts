import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { builtInGroups, scopeGroups, searchGroups, skillGroups, type Group } from './panel/view-model.ts'
import * as main from './worker.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true })
  }
})

async function makeFixtureHome(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-orca-hub-test-'))
  tempDirs.push(root)

  // Shared .agents
  await fs.mkdir(path.join(root, '.agents', 'skills', 'orca-cli'), { recursive: true })
  await fs.writeFile(
    path.join(root, '.agents', 'skills', 'orca-cli', 'SKILL.md'),
    '---\nname: orca-cli\ndescription: Operate Orca CLI.\n---\n# Orca CLI\n'
  )

  // Claude
  await fs.mkdir(path.join(root, '.claude', 'skills', 'clear-writing', 'references'), {
    recursive: true
  })
  await fs.writeFile(
    path.join(root, '.claude', 'CLAUDE.md'),
    '# Global Instructions\n\nKeep answers concise.\n'
  )
  await fs.writeFile(
    path.join(root, '.claude', 'settings.json'),
    JSON.stringify({
      theme: 'dark',
      autoCompactEnabled: true,
      apiKey: 'sk-ant-secret-value',
      enabledPlugins: { 'codex@openai-codex': true }
    })
  )
  await fs.writeFile(
    path.join(root, '.claude', 'skills', 'clear-writing', 'SKILL.md'),
    '---\nname: clear-writing\ndescription: Personal writing style skill.\n---\n# Clear Writing\n'
  )
  await fs.writeFile(
    path.join(root, '.claude', 'skills', 'clear-writing', 'references', 'language.md'),
    '# Language Rules\n'
  )

  // Codex (empty AGENTS.md + config.toml with secret bearer token)
  await fs.mkdir(path.join(root, '.codex', 'rules'), { recursive: true })
  await fs.writeFile(path.join(root, '.codex', 'AGENTS.md'), '')
  await fs.writeFile(
    path.join(root, '.codex', 'config.toml'),
    [
      'model = "gpt-6.2-sol"',
      'model_reasoning_effort = "low"',
      '[mcp_servers.node_repl]',
      'command = "node_repl.exe"',
      '[mcp_servers.remote]',
      'url = "https://user:pw@example.com/mcp?api_key=super-secret-token"',
      '[model_providers.custom]',
      'experimental_bearer_token = "super-secret-token"',
      '[plugins."browser@openai-bundled"]',
      'enabled = true'
    ].join('\n')
  )
  await fs.writeFile(
    path.join(root, '.codex', 'rules', 'default.rules'),
    'prefix_rule(pattern=["Get-Content"], decision="allow")\n'
  )

  // AGY / Gemini
  await fs.mkdir(path.join(root, '.gemini', 'config'), { recursive: true })
  await fs.writeFile(
    path.join(root, '.gemini', 'config', 'config.json'),
    JSON.stringify({ plugins: { swarm: { enabled: true } }, userSettings: { voiceName: 'Fola' } })
  )
  await fs.writeFile(path.join(root, '.gemini', 'config', 'mcp_config.json'), '')

  // Orca Bots
  await fs.mkdir(path.join(root, '.orca', 'bots', 'book', 'skills', 'keep-cache'), {
    recursive: true
  })
  await fs.writeFile(path.join(root, '.orca', 'bots', 'book', 'AGENTS.md'), '# Writer\n')
  await fs.writeFile(path.join(root, '.orca', 'bots', 'book', 'SOUL.md'), '# Book\n')
  await fs.writeFile(
    path.join(root, '.orca', 'bots', 'book', 'skills', 'keep-cache', 'SKILL.md'),
    '---\nname: keep-cache\ndescription: Keep cache warm.\n---\n'
  )
  await fs.writeFile(path.join(root, '.orca', 'bots', 'book', 'bot.json'), '{"name":"Writing Expert"}')

  return root
}

test('scans all scopes, builds skill matrix, redacts secrets, and lists skill files', async () => {
  const home = await makeFixtureHome()
  const host = mockHost({
    settings: { homeOverride: home, showOrcaBots: true }
  })
  const worker = await mountWorker(main, { host })

  const snap = await worker.request('hub.snapshot')
  assert.equal(snap.scopes.claude.instructions[0]?.status, 'present')
  assert.equal(snap.scopes.codex.instructions[0]?.status, 'empty')
  assert.equal(snap.scopes.agy.instructions[0]?.status, 'missing')
  assert.equal(snap.scopes.claude.customSkills.length, 1)
  assert.equal(snap.scopes.claude.customSkills[0]?.name, 'clear-writing')
  assert.equal(snap.skillMatrix.length, 1)
  assert.equal(snap.skillMatrix[0]?.claude, 'real')
  assert.equal(snap.skillMatrix[0]?.codex, 'missing')
  assert.equal(snap.bots.length, 1)
  assert.equal(snap.bots[0]?.skills[0]?.name, 'keep-cache')

  // Sensitive TOML and JSON values must be redacted
  const tomlPreview = await worker.request('hub.readFile', {
    path: path.join(home, '.codex', 'config.toml')
  })
  assert.equal(tomlPreview.redacted, true)
  assert.ok(!tomlPreview.content.includes('super-secret-token'))
  assert.ok(!tomlPreview.content.includes('user:pw'))
  assert.ok(tomlPreview.content.includes('********'))

  const jsonPreview = await worker.request('hub.readFile', {
    path: path.join(home, '.claude', 'settings.json')
  })
  assert.equal(jsonPreview.redacted, true)
  assert.ok(!jsonPreview.content.includes('sk-ant-secret-value'))

  // Skill file tree
  const files = await worker.request('hub.listSkillFiles', {
    skillPath: path.join(home, '.claude', 'skills', 'clear-writing')
  })
  assert.ok(files.defaultFilePath?.endsWith('SKILL.md'))
  assert.ok(files.nodes.some((n) => n.label === 'references'))

  // Path outside allowed roots is rejected
  const outside = await worker.request('hub.readFile', {
    path: path.join(home, 'secret-outside.txt')
  })
  assert.ok(outside.error?.includes('Access denied'))

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

/** One line per row, the way the panel reads. */
function lines(groups: Group[]): string[] {
  return groups.flatMap((g) => [g.title, ...g.rows.map((r) => `  ${r.title} ${r.value ?? ''}`.trimEnd())])
}

test('turns a scan into short rows, without empty groups or secrets', async () => {
  const home = await makeFixtureHome()
  const worker = await mountWorker(main, {
    host: mockHost({ settings: { homeOverride: home, showOrcaBots: true } })
  })
  const snap = await worker.request('hub.snapshot')

  const agy = lines(scopeGroups(snap, 'agy'))
  assert.deepEqual(agy.slice(0, 7), ['Settings', '  All settings', 'Instructions', '  GEMINI.md Not set', 'Plugins', '  swarm On', 'Config'])
  assert.equal(agy.at(-1), '  mcp_config.json Empty')

  const claude = lines(scopeGroups(snap, 'claude'))
  assert.ok(claude.includes('  clear-writing Claude only'))
  assert.ok(claude.includes('  codex On'))

  const codex = scopeGroups(snap, 'codex')
  assert.ok(lines(codex).includes('  AGENTS.md Empty'))
  assert.ok(lines(codex).some((l) => l.startsWith('  default.rules ')))
  assert.ok(!JSON.stringify(snap).includes('super-secret-token'))
  assert.ok(!JSON.stringify(snap).includes('user:pw'))

  assert.deepEqual(lines(scopeGroups(snap, 'shared')), ['Skills', '  Built-in 1'])
  assert.deepEqual(lines(builtInGroups(snap, 'shared')), ['Skills', '  orca-cli Orca'])
  assert.deepEqual(lines(scopeGroups(snap, 'bots')), ['Bots', '  Writing Expert'])
  assert.deepEqual(lines(searchGroups(snap, 'CACHE')), ['Bots', '  keep-cache Writing Expert'])
  assert.deepEqual(searchGroups(snap, 'no such thing'), [])

  const skill = snap.scopes.claude.customSkills[0]
  const { nodes } = await worker.request('hub.listSkillFiles', { skillPath: skill.path })
  assert.deepEqual(
    lines(skillGroups(snap, skill, nodes)).filter((l) => !l.includes('SKILL.md')),
    ['Skill', '  Use', 'Available in', '  Claude Yes', '  Codex No', '  AGY No', '  Shared No', 'Files', '  references 1 file']
  )
  await worker.deactivate()
})
