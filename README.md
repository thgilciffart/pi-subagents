# pi-subagents

Background subagents for [Pi](https://pi.dev) with nesting, steering, turn-pausing waits, `@model:` selection, and a live sidebar.

## Install

Install the package with Pi and run `/reload`.

```sh
pi install npm:@thgilciffart/pi-subagents
```

To install the latest commit from Git instead of npm, use the GitHub URL.

```sh
pi install git:github.com/thgilciffart/pi-subagents
```

## How it works

Each subagent runs as a Pi session in the parent process and inherits your models, tools, skills, MCP servers, and extensions.

- Subagents start in the background and wake the parent when they finish.
- In interactive and RPC modes, `subagent_wait` ends the parent turn so you spend no tokens while waiting. You can keep messaging the parent. Pi starts a new turn when all waited subagents finish, or right away if one fails or is cancelled.
- In `print` and `json` modes, `subagent_wait` waits in place so Pi does not exit early.
- Subagents can start nested helpers up to `maxDepth` levels deep. Waiting subagents release their concurrency slot so they cannot deadlock.
- Stopping a subagent cancels every helper under it. Finished sessions emit `session_shutdown` and close their MCP servers right away.

## Tools

| Tool | Parameters | Behavior |
|---|---|---|
| `subagent_start` | `task`, optional `agent`, `model`, `thinking`, `fork`, `worktree` | Starts a background subagent and returns its id. |
| `subagent_message` | `id`, `message` | Steers a running subagent or continues a finished, failed, cancelled, or interrupted one. |
| `subagent_wait` | optional `ids` | Pauses the turn until the named subagents finish, or all active ones if you omit `ids`. Call it alone in its turn. |
| `subagent_read` | optional `id`, `tail` | Lists all subagents when you omit `id`, or reads one transcript. |
| `subagent_stop` | `id` | Cancels the subagent and all nested helpers beneath it. |

## Choose models with `@model:`

Type `@model:` in the Pi editor to pick from your scoped models, or all available models when no scope is set. Normal `@` file completion still works.

```text
use @model:deepseek/deepseek-flash to research this, and @model:fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast to review it
```

Each tag sets the model for that subagent without changing your parent session model. When you omit `@model:`, a subagent uses the model in its agent profile, or falls back to the parent model.

## Agent profiles

Save markdown profiles in `.pi/agents/` for a trusted project or in `~/.pi/agent/agents/` globally. A project profile overrides a global profile with the same name.

```markdown
---
name: explorer
description: Search the repository and summarize findings
model: deepseek/deepseek-flash
thinking: low
---
Search the codebase and cite file paths with line numbers.
```

Supported frontmatter fields are `name`, `description`, `model`, `thinking`, and `thinkingLevel`. Pi appends the body to the subagent system prompt.

## Sidebar and session viewer

While subagents run, a live `Subagents` tree appears above the editor. When you open the sidebar, Pi hides that widget.

In fullscreen TUI mode, press `Shift+Left`, press `Alt+A`, or run `/agents` to open the left-hand sidebar.

- Select `main` or any subagent with `Up` and `Down`, or type to filter. Press `Enter` or click a row to open a tab.
- Return focus to the main chat with `Tab`, `Shift+Right`, selecting `main`, or clicking the right pane. The sidebar stays open.
- Inside a subagent tab, scroll with `Up`, `Down`, `PageUp`, `PageDown`, or the mouse wheel.
- Toggle tool outputs with `Ctrl+O`, toggle thinking blocks with `Ctrl+T`, steer or continue with `m`, stop with `x`, cycle tabs with `Alt+[` and `Alt+]`, and close a tab with `Ctrl+W` or `×`.
- Drag the vertical divider or press `+` and `-` to resize the sidebar. Press `Shift+Left`, `Escape`, or click `+` to return to the list. Press `q` or click `‹` to close it.

In non-fullscreen TUI modes, `Shift+Left`, `Alt+A`, and `/agents` open a centered overlay switcher with the same session controls.

## Saved transcripts

Pi saves subagent transcripts beside the parent session under `.subagents/<parent-session-id>/`, so they stay out of your normal session list.

If Pi exits while subagents run, reopening the session marks them as `interrupted` without restarting them. On your next message, Pi sends the parent a recovery note listing interrupted subagents and unanswered tool calls so the parent can inspect or continue them.

Ephemeral sessions (`--no-session`) store transcripts in an OS temp directory and remove them on shutdown. Ephemeral worktrees stay on disk when dirty.

## Settings

Run `/subagents` to open the settings panel, or pass arguments directly.

```text
/subagents maxConcurrency 12
/subagents maxDepth 3 --project
/subagents reset
```

Settings live in `~/.pi/agent/subagents.json` or `.pi/subagents.json` for trusted projects. Environment variables override both.

| Setting | Environment variable | Default | Range |
|---|---|---|---|
| `maxConcurrency` | `PI_SUBAGENTS_MAX_CONCURRENCY` | `8` | `1` to `64` |
| `maxDepth` | `PI_SUBAGENTS_MAX_DEPTH` | `2` | `1` to `8` |

## Development

```sh
bun install
bun run check
bun test
```
