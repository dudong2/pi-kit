# pi-delegate

One Pi tool for delegating a task or running independent tasks together. Each worker gets a fresh context and the same working directory. There are no built-in agents, skills, workflows, or named presets other than `current`.

## Load it

Requires Pi 1.12 or newer and a working Pi model login. From this directory:

```sh
pi -e ./pi-delegate.ts
```

To keep it loaded, follow the [Pi Kit installation instructions](../../README.md). This replaces `pi-parallel` in Pi Kit: remove old standalone extension registrations, and ask Pi in natural language rather than using `/parallel`.

## Delegate work

For example, ask Pi: “Delegate the installation guide and the configuration reference to separate workers, then review the combined diff.” Pi decides what to delegate and whether tasks are independent enough to run together. These are tool calls made by the model:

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

Omitting the preset always uses `current`, even if other presets are configured or allowed in the request. `current` inherits the active Pi model and thinking level and uses a disposable Pi session. A worker that cannot match that model or thinking level fails instead of using a different selection.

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
      "prompt": "Follow the existing documentation style."
    }
  }
}
```

- **Pi preset** (no `command`): `model` is an exact `provider/model-id`, `thinking` is a Pi thinking level, and omitted values inherit the current selection. `prompt` is optional and is added to the worker's instructions.
- **Command preset**: `command` is one executable on `PATH` or an absolute path, and `args` is an optional array of literal arguments. Model and reasoning flags are those of your CLI. The command or wrapper must run non-interactively from a fresh context, read the full prompt from UTF-8 stdin, print the result to stdout, and exit nonzero on failure. If your CLI has a different interface or output format, adapt it in your wrapper. Commands run without an intervening shell and use their own auth, tools, permissions, and session-persistence settings. Configure only commands you trust to operate in your workspace.

Allow a named preset on the **first line of a new request**. Put the actual request on the following lines:

```text
@delegate debugger writer
Have debugger investigate the startup error and writer update only docs/configuration.md. Review both results.
```

Pi can then call:

```js
delegate({ preset: "debugger", task: "Investigate the startup error." })

delegate({
  tasks: [
    { preset: "debugger", task: "Fix the startup error in src/startup.ts." },
    { preset: "writer", task: "Update only docs/configuration.md." },
  ],
})
```

The directive applies only to that request; it is not a slash command or persistent permission. Submit it when Pi is idle, not as a queued message. An unknown or unapproved preset rejects the whole call before any workers start.

## Development

```sh
# Run npm ci at the repository root first.
npm test
npm run typecheck
```

The tests use local process fixtures and don't call model providers.
