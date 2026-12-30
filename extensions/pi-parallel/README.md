# pi-parallel

One Pi tool for independent tasks that are worth running concurrently. Each task runs in a fresh, disposable Pi process using the parent's current model, thinking level, and working directory. There are no agent profiles, skills, or concurrency settings.

## Load it

Requires Pi 1.12 or newer and a working Pi model login. From this directory:

```sh
pi -e ./pi-parallel.ts
```

To keep it loaded, follow the [Pi Kit installation instructions](../../README.md). You can then ask Pi, for example, “Update the installation guide and the configuration reference in parallel, then review the combined diff.”

## Request parallel execution explicitly

```text
/parallel Run the pi-tiny and pi-btw tests, then compare the results.
```

Write a normal request; no separator, task list, or `context` argument is required. The main model can perform sequential prerequisites (for example, preparing shared fixtures) with its usual tools. It uses the current conversation to build the shared context and at least two independent worker tasks, then reviews and integrates the results. If the work cannot be split safely, it should explain or ask for clarification rather than silently doing everything serially. Pi reports when no workers were started.

## Tool call

The model can still call `parallel` directly on ordinary turns when it finds independent work.

```js
parallel({
  context: "Update the docs for the new CLI without dropping the legacy flags; older clients still use them.",
  tasks: [
    "Update only docs/install.md. Verify the commands against the current CLI.",
    "Update only docs/configuration.md. Check defaults and legacy flag compatibility in the source.",
  ],
})
```

Workers don't see the parent conversation. Put the common goal, decisions, and constraints in optional `context`; make each task self-contained and name the files it owns. Workers share the filesystem. Assign disjoint write scopes and run dependent tasks or repo-wide edits sequentially. Workers may read, edit, write, or run commands using the Pi core tools that are active in the parent. This is tool selection, **not** sandboxing or inheritance of approval hooks from other extensions.

If the parent has `session_query` active from a file-based Pi extension, the worker loads that extension explicitly and can look up already indexed history in the configured project. Workers aren't saved or indexed as sessions. The current parent turn may not be searchable yet, so pass current decisions explicitly. Extra projects enabled only in the parent's session are not copied into workers. `session-search` is optional; other extensions, extension-only providers, and parent-only authentication overrides are not inherited. A worker that cannot match the parent's model and thinking level fails instead of using a different selection.

Each task returns `{ task, status, output }` in input order. Workers start together without an extension-imposed cap, so use only as many tasks as have meaningful independent work. One failure does not discard the other results. The transcript shows a shared-context preview, elapsed time, and the status of each task while it runs. Expand the tool card to see the full context and task instructions, and to inspect individual outputs after completion. Cancelling the parent run (Esc in the TUI) stops live workers; it does not undo edits already made.

## Development

```sh
# Run npm ci at the repository root first.
npm test
npm run typecheck
```

The tests exercise process handling with a local child-process fixture; they do not call a model provider.
