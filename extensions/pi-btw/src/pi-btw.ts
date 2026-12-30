import { randomUUID } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { copyToClipboard, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { streamAnswer, visibleAssistantText, type Turn } from "./conversation.ts";
import { BtwHistoryStore } from "./history.ts";
import { BtwPanel, cleanText } from "./panel.ts";

const WIDGET = "pi-btw";
const MAX_HISTORY = 60;
const MAX_REPLAY = 11;

type Request = { turn: Turn; controller: AbortController };

function focusedComponent(tui: TUI): Component | null {
  // Pi's regular and fullscreen renderers expose this; the extension TUI
  // interface only declares setFocus().
  return (tui as TUI & { getFocusedComponent?: () => Component | null }).getFocusedComponent?.() ?? null;
}

export default function (pi: ExtensionAPI) {
  const turns = new Map<string, Turn>();
  let store: BtwHistoryStore | undefined;
  let selected: Turn | undefined;
  let active: Request | undefined;
  let liveAssistant: AssistantMessage | undefined;
  let mounted: { panel: BtwPanel; tui: TUI; previousFocus: Component | null } | undefined;
  let generation = 0;

  const redraw = () => mounted?.tui.requestRender();

  function hide(ctx: ExtensionContext) {
    if (!mounted) return;
    const { panel, tui, previousFocus } = mounted;
    mounted = undefined;
    if (panel.focused) tui.setFocus(previousFocus);
    ctx.ui.setWidget(WIDGET, undefined);
  }

  function save(ctx: ExtensionContext, turn: Turn) {
    const current = store;
    if (!current) return;
    void current.append(turn).catch(() => {
      if (store === current) ctx.ui.notify("Could not save BTW history.", "warning");
    });
  }

  function cancel(ctx: ExtensionContext) {
    const request = active;
    if (!request) return;
    active = undefined;
    request.turn.status = "cancelled";
    request.controller.abort();
    save(ctx, request.turn);
  }

  async function copy(ctx: ExtensionContext) {
    const turn = selected;
    const answer = cleanText(turn?.answer ?? "").trim();
    if (!answer) return;
    const current = generation;
    try {
      await copyToClipboard(answer);
      if (current === generation && selected === turn && mounted) {
        mounted.panel.copied = true;
        redraw();
      }
    } catch {
      if (current === generation) ctx.ui.notify("Could not copy the BTW answer.", "error");
    }
  }

  function showAnswer(turn: Turn) {
    selected = turn;
    mounted?.panel.view(turn);
    redraw();
  }

  function branch(ctx: ExtensionContext) {
    return new Set(ctx.sessionManager.getBranch().map(({ id }) => id));
  }

  function belongsToBranch(turn: Turn, ids: Set<string>) {
    return turn.leafId === null || ids.has(turn.leafId);
  }

  function history(ctx: ExtensionContext) {
    const ids = branch(ctx);
    return [...turns.values()].reverse().filter((turn) => belongsToBranch(turn, ids))
      .sort((a, b) => b.askedAt - a.askedAt).slice(0, MAX_HISTORY);
  }

  function replay(ctx: ExtensionContext, from: Turn | undefined): Turn[] {
    if (!from) return [];
    const ids = branch(ctx);
    const earlier: Turn[] = [];
    const seen = new Set<string>();
    let current: Turn | undefined = from;
    while (current && earlier.length < MAX_REPLAY && !seen.has(current.id) && belongsToBranch(current, ids)) {
      seen.add(current.id);
      if (current.status === "complete") earlier.push(current);
      current = current.parentId ? turns.get(current.parentId) : undefined;
    }
    return earlier.reverse();
  }

  function open(ctx: ExtensionContext) {
    if (!mounted) {
      ctx.ui.setWidget(WIDGET, (tui, theme) => {
        const panel = new BtwPanel(theme, {
          terminalRows: () => tui.terminal.rows,
          redraw,
          isBusy: () => active !== undefined,
          history: () => history(ctx),
          onSelect: showAnswer,
          onAsk: (question) => ask(ctx, question, selected),
          onCopy: () => void copy(ctx),
          onEscape: () => {
            if (active) {
              const turn = active.turn;
              cancel(ctx);
              showAnswer(turn);
            } else {
              hide(ctx);
            }
          },
        });
        mounted = { panel, tui, previousFocus: focusedComponent(tui) };
        return panel;
      }, { placement: "aboveEditor" });
    }
    if (mounted && !mounted.panel.focused) {
      mounted.previousFocus = focusedComponent(mounted.tui);
      mounted.tui.setFocus(mounted.panel);
    }
  }

  function resetView(ctx: ExtensionContext) {
    generation++;
    liveAssistant = undefined;
    cancel(ctx);
    hide(ctx);
    selected = undefined;
  }

  function ask(ctx: ExtensionContext, question: string, from?: Turn) {
    if (active) {
      showAnswer(active.turn);
      return;
    }
    const earlier = replay(ctx, from);
    const turn: Turn = {
      id: randomUUID(), parentId: earlier.at(-1)?.id ?? null, leafId: ctx.sessionManager.getLeafId(),
      question, askedAt: Date.now(), answer: "", status: "running",
    };
    turns.set(turn.id, turn);
    const request: Request = { turn, controller: new AbortController() };
    active = request;
    showAnswer(turn);
    void answer(ctx, request, earlier);
  }

  async function answer(ctx: ExtensionContext, request: Request, earlier: readonly Turn[]) {
    const { turn, controller } = request;
    try {
      await streamAnswer(ctx, `pi-btw:${turn.id}`, turn, earlier, controller.signal, () => {
        if (active === request) redraw();
      }, liveAssistant);
      if (active !== request) return;
      turn.status = "complete";
      save(ctx, turn);
    } catch (error) {
      if (active !== request) return;
      turn.status = "error";
      turn.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (active === request) {
        active = undefined;
        redraw();
      }
    }
  }

  pi.on("agent_start", () => { liveAssistant = undefined; });
  pi.on("agent_end", () => { liveAssistant = undefined; });
  pi.on("message_start", ({ message }) => {
    if (message.role === "assistant") liveAssistant = undefined;
  });
  pi.on("message_update", ({ message }) => {
    if (message.role === "assistant") liveAssistant = visibleAssistantText(message);
  });
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant") liveAssistant = visibleAssistantText(message);
  });
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile) return;
    const current = new BtwHistoryStore(sessionFile, ctx.sessionManager.getSessionId());
    store = current;
    try {
      const restored = await current.load();
      if (store === current) for (const turn of restored) turns.set(turn.id, turn);
    } catch {
      if (store === current) ctx.ui.notify("Could not restore BTW history.", "warning");
    }
  });
  pi.on("session_tree", (_event, ctx) => resetView(ctx));
  pi.on("session_shutdown", async (_event, ctx) => {
    resetView(ctx);
    const current = store;
    store = undefined;
    turns.clear();
    await current?.flush();
  });

  pi.registerCommand("btw", {
    description: "Ask a side question, or open BTW history",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("BTW requires Pi's interactive terminal.", "warning");
        return;
      }
      open(ctx);
      const question = args.trim();
      if (question) ask(ctx, question);
      else {
        // Restore an answer for Tab when reopening history in a new widget.
        if (selected) mounted?.panel.view(selected);
        mounted?.panel.openHistory();
        redraw();
      }
    },
  });
}
