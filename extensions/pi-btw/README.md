# pi-btw

An OMP-style inline side-question panel for Pi. The main editor stays visible underneath while you read, type follow-ups, and browse history inside the panel. The main agent can keep working while the side answer streams.

## Install

Follow the [Pi Kit installation instructions](../../README.md) with Pi 1.12 or newer, then run `/reload` in an open Pi session. To try just this extension, run `pi -e ./src/pi-btw.ts` from this directory.

## Use it

| Input | Result |
| --- | --- |
| `/btw <question>` | Start a new side topic with the current session as background. |
| `/btw` | Open history in the same panel. Use `↑` / `↓` to preview an answer's first line, and `Enter` to open the exchange. If there are no exchanges yet, type a question there. |
| Type a follow-up and press `Enter` | Continue the selected side topic without leaving the panel. |
| `Tab` | Switch between the answer and history, keeping the highlighted history entry. |
| `Alt+C` | Copy the displayed answer as Markdown. |
| `↑` / `↓` | Scroll a long answer without leaving the follow-up input. |
| `Esc` | Cancel the running BTW answer and keep its partial text; press again to close. If BTW is idle, close immediately. |

While the panel has focus, `Esc` never interrupts the main answer. Closing restores the previous editor focus without changing its draft; subsequent `Esc` presses in the main editor behave normally. The panel follows Pi's interrupt keybinding.

BTW snapshots the current branch when the question is sent. The snapshot includes saved tool results and the visible text of the main answer so far, not in-progress reasoning or tool calls. It uses the active model and configured provider in a separate request, runs no tools, and does not add anything to the main conversation. The side request may incur normal model charges. Pi's normal input recall can still include the typed slash command.

The history panel shows up to 60 recent exchanges for the current branch. Completed answers and partial answers kept after cancellation are saved as plain text in a `<session-file>.btw` sidecar, not the main session log. They are restored on `/reload` or when resuming that Pi session. Switching branches shows the history anchored to the current branch's ancestry. `--no-session` keeps everything in memory; to remove saved BTW data from a persisted session, remove its `.btw` sidecar.

## Development

```sh
# Run npm ci at the repository root first.
npm run typecheck
npm test
```

The tests use in-process model streams to check the extension's state and rendering without provider credentials.
