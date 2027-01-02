# pi-delegate

One Pi tool and an optional `/delegate` command for delegating a task or running independent tasks together. Each worker gets a fresh context and the same working directory. There are no built-in agents, skills, workflows, or named presets other than `current`.

## Load it

Requires Pi 1.12 or newer and a working Pi model login. From this directory:

```sh
pi -e ./src/pi-delegate.ts
```

To keep it loaded, follow the [Pi Kit installation instructions](../../README.md). This replaces `pi-parallel` in Pi Kit: remove old standalone extension registrations and use `/delegate` instead of `/parallel`.

## Delegate work

Explicitly request delegation from the Pi editor:

```text
/delegate Review the installation guide and configuration reference, then report the findings.
```

Pi decides whether to send a single task or run independent tasks together. It can also call `delegate` on its own during an ordinary chat turn. These are tool calls made by the model:

```js
delegate({ task: "Review the installation steps in docs/install.md." })

delegate({
  context: "Keep the existing flags working for older clients.",
  tasks: [
    "Update only docs/install.md.",
    "Update only docs/configuration.md.",
  ],
})
```

`/delegate` without `--preset` and delegation during an ordinary chat turn always use `current`, even if other presets are configured. `current` inherits the active Pi model and thinking level and uses a disposable Pi session. A worker that cannot match that model or thinking level fails instead of using a different selection.

The worker does not see the parent conversation. Use `context` for shared goals, decisions and constraints, and give each task its own instructions and file scope. Workers share real files, so assign disjoint write scopes and run dependent or repository-wide edits sequentially. Pi workers keep the parent's active built-in file and shell tools, and optionally `session_query` if it comes from an active file-based extension. Other extensions, approval hooks, and parent-only providers or auth overrides are not inherited. Tool selection is not sandboxing.

Results are `{ task, preset, status, output }` in input order. One failure does not discard its siblings. The tool displays progress while workers run. Esc cancels active workers but does not undo changes already made.

## Configure presets (optional)

Put `delegate.json` in your Pi agent directory (normally `~/.pi/agent/delegate.json`), not in the project. Edit the example to use models, commands, and paths available on your machine:

```json
{
  "presets": {
    "reviewer": {
      "model": "provider/model-id",
      "thinking": "high",
      "description": "Pi · read-only review",
      "prompt": "Review only; do not edit files. Report findings with file paths."
    },
    "debugger": {
      "command": "omp",
      "args": ["--print", "--no-session", "--model", "provider/model-id", "--thinking", "high"],
      "prompt": "Report the root cause, changes, and verification."
    },
    "writer": {
      "command": "/absolute/path/to/your-agy-wrapper",
      "args": ["--model", "your-model-id", "--effort", "medium"],
      "description": "AGY · documentation",
      "prompt": "Follow the existing documentation style."
    }
  }
}
```

- **Pi preset** (no `command`): `model` is an exact `provider/model-id`, `thinking` is a Pi thinking level, and omitted values inherit the current selection. `prompt` is optional and is added to the worker's instructions.
- **Command preset**: `command` is one executable on `PATH` or an absolute path, and `args` is an optional array of literal arguments. Model and reasoning flags are those of your CLI. The command or wrapper must run non-interactively from a fresh context, read the full prompt from UTF-8 stdin, print the result to stdout, and exit nonzero on failure. If your CLI has a different interface or output format, adapt it in your wrapper. Commands run without an intervening shell and use their own auth, tools, permissions, and session-persistence settings. Configure only commands you trust to operate in your workspace.

Select one preset for all workers in the request:

```text
/delegate --preset writer Update docs/install.md and docs/configuration.md.
```

Type `/delegate --preset ` and press **Tab** to see configured presets, or type a prefix such as `wr` before pressing Tab to narrow the list. The optional `description` is shown in completions. Without one, completions show the Pi model and thinking level or the command's executable name, not its arguments or prompt.

Submit the command when Pi is idle. The choice applies only to that turn, including any subsequent `delegate` calls in the turn. An unknown or invalid named preset is rejected before the model starts; it does not fall back to `current`. The previous `@delegate` marker no longer selects presets.

## Development

```sh
# Run npm ci at the repository root first.
npm test
npm run typecheck
```

The tests use local process fixtures and don't call model providers.
