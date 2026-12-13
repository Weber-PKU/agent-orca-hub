# Agent Hub

An [Orca](https://orca.dev) sidebar panel for the global files and settings of your coding agents.

![Three pages of the Agent Hub panel: the Claude tab, its settings page, and the model settings.](assets/cover.png)

| Tab | Folder | Shows |
| --- | --- | --- |
| Claude | `~/.claude` | `CLAUDE.md`, skills, plugins, MCP servers, settings, scripts |
| Codex | `~/.codex` | `AGENTS.md`, rules, skills, MCP servers, plugins, `config.toml`, hooks |
| AGY | `~/.gemini` | `GEMINI.md`, skills, MCP servers, plugins, config, hooks |
| Shared | `~/.agents` | Skills and hooks shared between agents |
| Bots | `~/.orca/bots` | Each Orca bot's project, workspaces, model, memory, files and skills |

## Install

In Orca, open Settings → Plugins and search for Agent Hub, or run:

```text
orca plugin install Weber-PKU/agent-orca-hub
```

The plugin runs with full access, because it reads and changes files in your home folder. Orca shows what it asks for before it starts.

Tested on Windows 11 with Orca 1.4.308. macOS and Linux are supported in the code but not tested yet.

## Settings

Claude Code, Codex and AGY each have an **All settings** page with every setting the installed version knows, as switches, pickers and text boxes.

| CLI | Settings come from | Saved in |
| --- | --- | --- |
| Claude Code | The Agent SDK release for the same version, plus the settings and variables reference | `~/.claude/settings.json`, a few in `~/.claude.json` |
| Codex | The config schema at the release tag, plus `codex features list` | `~/.codex/config.toml`, written by Codex itself |
| AGY | The published schema, keys checked against the program | `~/.gemini/antigravity-cli/settings.json` |

- The first time a CLI version is seen, its list of settings is downloaded from the vendor and made on your computer, which takes up to about 20 seconds. After that it is read from `~/.agent-hub/catalogs`.
- A value the installed version would refuse is not saved. Settings it does not know are listed under "Needs attention".
- Only the changed value is touched; the rest of the file keeps every character. List items that a CLI added meanwhile are kept, and any other change made elsewhere stops the save.
- The file as it was before each change is kept in `~/.agent-hub/backups`, the last 20 of every file.

## Other changes

- **Files**: global `CLAUDE.md`, `AGENTS.md` and `GEMINI.md`, Codex rules, a bot's `SOUL.md`, and text files of your own skills, as long as they are UTF-8. Files that Orca or claude.ai writes are view only.
- **Switches** for plugins, Codex MCP servers, and the skills of Claude Code and Codex.
- **Bots**: model and effort, and single facts of a bot's memory, through the `orca` command. Orca has no command to delete, pause or rebind a bot; "Open in Orca" opens the bot's workspace, and the rest is in its settings there.
- **Leftover folders** of bots deleted in Orca can be deleted here. They move to `~/.agent-hub/deleted`.

## Privacy

- Nothing is collected or sent. The plugin only downloads the lists of settings, from `registry.npmjs.org`, `code.claude.com`, `raw.githubusercontent.com` and `antigravity.google`. The address contains the CLI version and nothing about you.
- Passwords, tokens and keys in config files show as `********` and never reach the panel. Press the stars, or the copy button of a setting, to copy one: the worker puts it on the clipboard itself, and on Windows keeps it out of the clipboard history. A config file with a syntax error is not shown, because its secrets could not be hidden.
- Credential files such as `.credentials.json` and `auth.json` are never read.
- To show a bot's project and model, the plugin reads Orca's own profile database. It never writes to it.

## Development

```powershell
orca plugin types . --json                        # typings of the installed Orca
npx -p typescript@5.9 tsc --noEmit -p .
orca plugin test . --json
orca plugin dev load . --json
node scripts/check-catalogs.mjs                   # makes the lists of settings and checks them
```

[AGENTS.md](AGENTS.md) explains the structure and what to check after an Orca or CLI update.

## License

[MIT](LICENSE). Includes [marked](https://github.com/markedjs/marked) (MIT), [jsonc-parser](https://github.com/microsoft/node-jsonc-parser) (MIT) and [smol-toml](https://github.com/squirrelchat/smol-toml) (BSD-3-Clause), each with its license beside it.

Agent Hub is an independent project. Claude, Codex, Antigravity and Orca belong to their owners, who do not endorse it.
