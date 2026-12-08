# Claude config (Buzz plugin)

A **Claude config** page in Buzz's apps list that shows what Claude Code loads on this
computer, and lets you read each file. It's read-only.

| Section | What it lists | Where it looks |
| --- | --- | --- |
| Skills | every `SKILL.md`, with its name and description | `~/.claude/skills` (folders, linked folders and claude.ai synced skills), each plugin's `skills/` and the skill paths its `plugin.json` names |
| Hooks | one row per hook command, by event and matcher | `hooks` in `~/.claude/settings.json` and `settings.local.json`, each plugin's `hooks/hooks.json` |
| Agents | subagent definitions | `~/.claude/agents`, each plugin's `agents/` |
| Commands | slash commands | `~/.claude/commands`, each plugin's `commands/` |
| MCP servers | server name and its URL or command | `mcpServers` in `~/.claude.json`, each plugin's `.mcp.json` / `mcp.json` |
| Plugins | installed and synced plugins, whether each is enabled, and what it adds | `~/.claude/plugins/installed_plugins.json`, `~/.claude/plugins/synced` |
| Instructions | `CLAUDE.md`, output styles and rules | `~/.claude` |
| Settings | settings, keybindings and plugin catalogs | `~/.claude` |

- The page fills Buzz's left sidebar the way Messages does: one collapsible section per kind, one row per item. Filter by source (you, or a plugin), or search across every section at once.
- Pick an item to read its file: Markdown is rendered with its frontmatter shown as fields,
  JSON is pretty-printed, scripts are shown as code. A skill or plugin also lists the other
  files in its folder, so you can open its scripts and references.
- MCP server `env` and `headers` values are hidden.
- **Refresh** reads everything again.

## Install

In Buzz, open **Settings → Plugins → Manage plugins → Add**, then **Browse** to this folder.
The plugin needs file access (`host.files`) to read `~/.claude`.
