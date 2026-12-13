// Makes the list of settings for the CLIs installed here and says what came out. Run it after a CLI
// or its vendor's pages changed: node scripts/check-catalogs.mjs [claude] [codex] [agy]
import { buildCatalog } from '../src/settings/catalog.ts'
import { installedCli } from '../src/settings/cli.ts'

const wanted = process.argv.slice(2)
for (const cli of wanted.length > 0 ? wanted : ['claude', 'codex', 'agy']) {
  const installed = await installedCli(cli)
  if (!installed) {
    console.log(`${cli}: not installed`)
    continue
  }
  const { fields } = await buildCatalog(cli, installed)
  const names = fields.map((field) => field.path.join('.'))
  const twice = names.filter((name, i) => names.indexOf(name) !== i)
  const kinds = Object.entries(Object.groupBy(fields, (field) => field.kind)).map(([kind, list]) => `${list.length} ${kind}`)
  console.log(`${cli} ${installed.version}: ${fields.length} settings (${kinds.join(', ')})`)
  if (twice.length > 0) throw new Error(`Listed twice: ${twice.join(', ')}`)
}
