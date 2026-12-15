# pi-subagent

Live, interactive cross-platform Pi subagents with zero external dependencies.

Each subagent runs in its own Pi process and context, can communicate back to the parent session, and can be watched or steered live from `/subagent`.

## Highlights

- **Zero external dependencies** — Runs on Pi's native RPC mode and Node.js built-ins; works across Windows, macOS, Linux, and SSH without `tmux`.
- **Live, non-blocking console** — Open `/subagent` anytime (even mid-wait) to watch native Pi message/tool rendering, steer, queue or edit follow-ups, abort, and switch tabs without interrupting running children.
- **Safe, flexible prompt handling (`confirmMode`)** — Handles any child extension's blocking UI prompts (including permission gates) via `confirmOnParent` (inspect in `/subagent` or reject directly without accidental approvals), `console` (non-intrusive badge), or `alwaysReject`.
- **Isolated peers with bidirectional messaging** — Separate OS processes and contexts with full normal Pi capabilities (no nested spawns), plus `message_parent` so subagents can report back asynchronously even under read-only tool allowlists.
- **Clean lifecycle & traceable archives** — Survives `/reload`, lazily restores suspended runs on demand (zero idle processes on resume), auto-archives unused runs after `maxIdleTurns`, and keeps read-only logs on disk until the parent session is deleted (0 LLM context overhead).
- **Low prompt overhead, zero global hotkeys** — Supports `direct` / `codemode` / `deferred` exposure, `background` / `foreground` run modes with 1-line collapsible result cards, and never registers global shortcuts.

## Install

```bash
pi install npm:@jalaxy33/pi-subagent
```

Or from GitHub:

```bash
pi install git:github.com/jalaxy33/pi-subagent
```

Requires Pi and Node.js 22.19 or newer. Then run `/reload`.

## Commands

| Command | Action |
|---|---|
| `/subagent` | open the live subagent console (works while subagents run in background or during foreground waits) |
| `/subagent <prompt>` | delegate a task to a subagent |

## Keys

Inside `/subagent`:

| Key | Action | Config key |
|---|---|---|
| `Alt+H` / `Ctrl+P` · `Alt+L` / `Ctrl+N` | switch subagent tabs | `prevTab`, `nextTab` |
| `Ctrl+X` | close console; subagents keep running | `close` |
| `Esc` | abort busy subagent, or close when idle | `abort` |
| `Ctrl+K` | stop and archive subagent (with confirmation) | `stop` |

Standard Pi editor and display shortcuts work as usual: `Enter` sends or steers, `Alt+Enter` (`Ctrl+Q` on Windows/WSL) queues a follow-up, `Alt+Up` (`Alt+Q`) restores queued messages, `Ctrl+C` clears input, `Ctrl+O` / `Ctrl+T` or left-click expands tools and thinking, and `PgUp` / `PgDn` or mouse wheel scrolls.

## From the agent

```text
subagent({ action: "spawn", prompt, name?, files?, provider?, model?, thinking?, cwd?, tools?, autoStop?, timeoutSeconds? })
subagent({ action: "list" })
subagent({ action: "status", handle })
subagent({ action: "wait", handle, timeoutSeconds? })   // foreground mode only
subagent({ action: "send", handle, message, followUp?, timeoutSeconds? })
subagent({ action: "rename", handle, name })
subagent({ action: "stop", handle })                    // or { action: "stop", all: true, idleOnly?: true }
```

Managed subagents inherit your provider, model, thinking level, working directory, and default tools, cannot spawn nested subagents, and receive `message_parent({ message })` to message the parent session asynchronously.

## Configuration

| File | Scope |
|---|---|
| `~/.pi/agent/subagent.json` | all projects |
| `<project>/.pi/subagent.json` | one project |

`PI_SUBAGENT_EXPOSURE` overrides `exposure`. Run `/reload` after editing.

```json
{
  "exposure": "direct",
  "defaultRunMode": "background",
  "defaultTimeoutSeconds": 600,
  "maxIdleTurns": 2,
  "confirmMode": "confirmOnParent",
  "keybindings": {
    "prevTab": ["alt+h", "ctrl+p"],
    "nextTab": ["alt+l", "ctrl+n"],
    "close": "ctrl+x",
    "abort": "escape",
    "stop": "ctrl+k"
  }
}
```

### Shipped defaults

| Key | Default | Values |
|---|---|---|
| `exposure` | `"direct"` | `"direct"`, `"codemode"`, `"deferred"` |
| `defaultRunMode` | `"background"` | `"background"` (return handle, deliver summary card asynchronously on completion; `print`/`json` sessions always run foreground), `"foreground"` (wait in call) |
| `defaultTimeoutSeconds` | `600` | positive integer (seconds); auto-aborts a subagent turn on expiry (both background and foreground) |
| `maxIdleTurns` | `2` | non-negative integer (`0` disables auto-archiving) |
| `confirmMode` | `"confirmOnParent"` | `"confirmOnParent"`, `"console"`, `"alwaysReject"` |
| `keybindings` | table above | key string or `string[]` per action (`close` cannot be empty) |

## More

- [Design and working rules](docs/principles.md)

## License

MIT
