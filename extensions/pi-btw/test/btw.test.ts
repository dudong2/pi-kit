import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessageEventStream, type AssistantMessage, type Context, type Message, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { initTheme, type ExtensionAPI, type ExtensionCommandContext, type Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Component, type Focusable, type TUI } from "@earendil-works/pi-tui";
import { pairToolHistory, type Turn } from "../src/conversation.ts";
import { BtwHistoryStore } from "../src/history.ts";
import { BtwPanel } from "../src/panel.ts";
import extension from "../src/pi-btw.ts";

initTheme("dark", false);
const theme = { fg: (_color: string, text: string) => text } as Theme;
const esc = "\x1b";

type Command = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
  return {
    role: "assistant", content, stopReason, api: "anthropic-messages", provider: "anthropic", model: "test-model",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: 2,
  };
}

function harness(options: { sessionFile?: string; sessionId?: string } = {}) {
  const mainInputs: string[] = [];
  const mainSignal = new AbortController();
  const mainEditor = {
    invalidate() {},
    render: () => [],
    focused: true,
    handleInput: (data: string) => {
      mainInputs.push(data);
      if (data === esc) mainSignal.abort();
    },
  };
  const h = {
    focus: mainEditor as (Component & Partial<Focusable>) | null, activeModel: true,
    leafId: "main-entry" as string | null, branch: ["main-entry"],
    notices: [] as string[], widgets: [] as string[],
    panel: undefined as Component | undefined,
    requests: [] as { context: Context; options: SimpleStreamOptions; stream: AssistantMessageEventStream }[],
  };
  const main: Message[] = [{ role: "user", content: "context from main", timestamp: 1 }];
  const commands = new Map<string, Command>();
  const events = new Map<string, (event: unknown, ctx: ExtensionCommandContext) => unknown>();
  const tui = {
    terminal: { rows: 28 }, getFocusedComponent: () => h.focus, requestRender() {},
    setFocus: (target: typeof h.focus) => {
      if (h.focus && "focused" in h.focus) h.focus.focused = false;
      h.focus = target;
      if (target && "focused" in target) target.focused = true;
    },
  } as unknown as TUI;
  const ctx = {
    mode: "tui",
    signal: mainSignal.signal,
    abort: () => mainSignal.abort(),
    get model() { return h.activeModel ? { id: "test-model", api: "anthropic-messages", provider: "anthropic" } : undefined; },
    sessionManager: {
      buildSessionProjection: () => ({ messages: main }),
      getBranch: () => h.branch.map((id) => ({ id })), getLeafId: () => h.leafId,
      getSessionFile: () => options.sessionFile, getSessionId: () => options.sessionId ?? "test-session",
    },
    modelRegistry: {
      streamSimple: (_model: unknown, context: Context, options: SimpleStreamOptions) => {
        const stream = createAssistantMessageEventStream();
        h.requests.push({ context, options, stream });
        return stream;
      },
    },
    ui: {
      setWidget: (_name: string, factory: ((tui: TUI, theme: Theme) => Component) | undefined, options?: { placement: string }) => {
        h.panel = factory?.(tui, theme);
        if (factory && options) h.widgets.push(options.placement);
      },
      notify: (message: string) => h.notices.push(message),
    },
  } as unknown as ExtensionCommandContext;
  extension({
    registerCommand: (name: string, command: { handler: Command }) => commands.set(name, command.handler),
    on: (name: string, handler: (event: unknown, ctx: ExtensionCommandContext) => unknown) => events.set(name, handler),
  } as unknown as ExtensionAPI);
  return Object.assign(h, {
    main, mainInputs, mainSignal, mainEditor, commands,
    run: (args = "") => commands.get("btw")!(args, ctx),
    event: (name: string, event = {}) => events.get(name)!(event, ctx),
    input: (data: string) => h.focus?.handleInput?.(data),
    render: () => h.panel?.render(85).map(stripTerminalSequences).join("\n") ?? "",
    finish: async (index: number, text: string) => {
      h.requests[index].stream.push({ type: "done", reason: "stop", message: assistant([{ type: "text", text }]) });
      await setImmediate();
    },
  });
}

test("streams above the editor through a detached, tool-free request; follow-ups replay only the selected topic", async () => {
  const h = harness();
  assert.deepEqual([...h.commands.keys()], ["btw"]);
  await h.run("first side question");
  assert.deepEqual(h.widgets, ["aboveEditor"]);
  assert.match(h.render(), /Answering/);
  const first = h.requests[0];
  assert.match(first.options.sessionId!, /^pi-btw:/);
  assert.equal(first.context.tools, undefined);
  assert.deepEqual(first.context.messages.map((m) => m.role), ["user", "user"]);
  assert.notEqual(first.context.messages[0], h.main[0]);
  first.stream.push({ type: "text_delta", contentIndex: 0, delta: "partial text", partial: assistant([]) });
  await setImmediate();
  assert.match(h.render(), /partial text/);
  await h.finish(0, "first answer");
  assert.match(h.render(), /first answer/);
  h.input(esc);
  assert.equal(h.panel, undefined);
  assert.equal(h.focus, h.mainEditor);
  await h.run();
  assert.match(h.render(), /history/);
  h.input("\r");
  assert.match(h.render(), /first answer/);
  h.input(esc);

  await h.run("unrelated side question");
  assert.equal(h.requests[1].context.messages.length, 2);
  await h.finish(1, "unrelated answer");
  h.input("\t");
  assert.match(h.render(), /history/);
  assert.match(h.render(), /first side question/);
  assert.match(h.render(), /↳ unrelated answer/);
  h.input("\x1b[B");
  assert.match(h.render(), /↳ first answer/);
  h.input("\r");
  assert.match(h.render(), /first answer/);
  h.input("\t");
  assert.match(h.render(), /↳ first answer/);
  h.input("\r");
  h.input("related follow-up");
  h.input("\r");
  const follow = h.requests[2];
  assert.deepEqual(follow.context.messages.map((m) => m.role), ["user", "user", "assistant", "user"]);
  assert.match(JSON.stringify(follow.context.messages), /first answer/);
  assert.doesNotMatch(JSON.stringify(follow.context.messages), /unrelated/);
  assert.notEqual(follow.options.sessionId, first.options.sessionId);
  assert.equal(h.main.length, 1);
  await h.finish(2, "follow-up answer");
});

test("takes a one-time snapshot of visible main streaming text, without duplicating persisted messages", async () => {
  const h = harness();
  h.event("message_update", { message: assistant([
    { type: "text", text: "visible main response so far" },
    { type: "thinking", thinking: "not visible" },
    { type: "toolCall", id: "unfinished", name: "read", arguments: {} },
  ]) });
  await h.run("what is the second idea?");
  const first = h.requests[0].context.messages;
  assert.deepEqual(first.map((message) => message.role), ["user", "assistant", "user"]);
  assert.match(JSON.stringify(first), /visible main response so far/);
  assert.doesNotMatch(JSON.stringify(first), /not visible|unfinished/);
  const final = assistant([{ type: "text", text: "final main response" }]);
  h.event("message_end", { message: final });
  assert.doesNotMatch(JSON.stringify(first), /final main response/);
  await h.finish(0, "a side answer");

  h.main.push(final);
  await h.run("what did main just finish saying?");
  const next = h.requests[1].context.messages;
  assert.deepEqual(next.map((message) => message.role), ["user", "assistant", "user"]);
  assert.match(JSON.stringify(next), /final main response/);
  await h.finish(1, "another side answer");
});

test("escape cancels only BTW, preserves partial output, and closes on the next press", async () => {
  const h = harness();
  await h.run("side question");
  assert.equal(h.focus, h.panel);
  const first = h.requests[0];
  first.stream.push({ type: "text_delta", contentIndex: 0, delta: "partial", partial: assistant([]) });
  await setImmediate();
  h.input("overlapping request");
  h.input("\r");
  assert.equal(h.requests.length, 1);
  assert.equal(first.options.signal?.aborted, false);
  h.input(esc);
  assert.equal(first.options.signal?.aborted, true);
  assert.equal(h.mainSignal.signal.aborted, false);
  assert.match(h.render(), /partial/);
  assert.match(h.render(), /Cancelled/);
  h.input(esc);
  assert.deepEqual(h.mainInputs, []);
  assert.equal(h.panel, undefined);
  assert.equal(h.focus, h.mainEditor);
  h.input(esc);
  assert.deepEqual(h.mainInputs, [esc]);
  assert.equal(h.mainSignal.signal.aborted, true);
  await h.run("next question");
  await h.finish(0, "late result from cancelled question");
  assert.doesNotMatch(h.render(), /late result/);
  await h.finish(1, "next answer");
});

test("closing a settled panel with Escape also leaves the main answer running", async () => {
  const h = harness();
  await h.run("side question");
  await h.finish(0, "side answer");
  h.input(esc);
  assert.equal(h.panel, undefined);
  assert.equal(h.focus, h.mainEditor);
  assert.equal(h.mainSignal.signal.aborted, false);
  assert.deepEqual(h.mainInputs, []);
});

test("tree navigation aborts the side request and keeps sibling-branch history out of view", async () => {
  const h = harness();
  await h.run("question on old branch");
  h.leafId = "sibling-entry";
  h.branch = [h.leafId];
  h.event("session_tree");
  assert.equal(h.requests[0].options.signal?.aborted, true);
  assert.equal(h.panel, undefined);
  assert.equal(h.focus, h.mainEditor);
  await h.finish(0, "late branch result");
  await h.run();
  assert.match(h.render(), /No side questions/);
  h.input("first question on new branch");
  h.input("\r");
  assert.match(h.render(), /first question on new branch/);
  assert.equal(h.requests.length, 2);
  await h.finish(1, "new branch answer");
});

test("a missing model or textless tool request surfaces an error without executing a tool", async () => {
  const h = harness();
  h.activeModel = false;
  await h.run("missing model");
  await setImmediate();
  assert.match(h.render(), /No active model/);
  assert.equal(h.requests.length, 0);
  h.activeModel = true;
  await h.run("tool request");
  h.requests[0].stream.push({ type: "done", reason: "toolUse", message: assistant([
    { type: "toolCall", id: "tool", name: "read", arguments: {} },
  ], "toolUse") });
  await setImmediate();
  assert.match(h.render(), /BTW does not run tools/);
  assert.equal(h.requests.length, 1);
});

test("restores only the owning session's branch-safe BTW log and replays a restored follow-up", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-btw-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessionFile = join(dir, "session.jsonl");
  await writeFile(sessionFile, "main transcript unchanged\n");
  const from = harness({ sessionFile });
  await from.event("session_start");
  await from.run("first question");
  await from.finish(0, "visible side answer");
  from.input("next question");
  from.input("\r");
  await from.finish(1, "follow-up answer");
  await from.event("session_shutdown");
  assert.equal(await readFile(sessionFile, "utf8"), "main transcript unchanged\n");
  const store = new BtwHistoryStore(sessionFile, "test-session");
  if (process.platform !== "win32") assert.equal((await stat(store.path)).mode & 0o777, 0o600);
  const saved = await store.load();
  assert.equal(saved.length, 2);
  assert.equal(saved[1].parentId, saved[0].id);
  assert.ok(saved.every((turn) => turn.leafId === "main-entry"));
  assert.equal((await new BtwHistoryStore(sessionFile, "different-session").load()).length, 0);

  const otherBranch = harness({ sessionFile });
  otherBranch.leafId = "other-entry";
  otherBranch.branch = [otherBranch.leafId];
  await otherBranch.event("session_start");
  await otherBranch.run();
  assert.match(otherBranch.render(), /No side questions/);
  assert.doesNotMatch(otherBranch.render(), /visible side answer/);
  otherBranch.leafId = "main-entry";
  otherBranch.branch = [otherBranch.leafId];
  otherBranch.event("session_tree");
  await otherBranch.run();
  assert.match(otherBranch.render(), /↳ follow-up answer/);
  otherBranch.input("\r");
  otherBranch.input("continue after resume");
  otherBranch.input("\r");
  const replay = otherBranch.requests[0].context.messages;
  assert.deepEqual(replay.map((message) => message.role), ["user", "user", "assistant", "user", "assistant", "user"]);
  assert.match(JSON.stringify(replay), /visible side answer/);
  await otherBranch.finish(0, "restored continuation");
  await otherBranch.event("session_shutdown");
});

test("writes settled visible answers only, recovering from a malformed append", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-btw-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new BtwHistoryStore(join(dir, "session.jsonl"), "owner");
  assert.deepEqual(await store.load(), []);
  const base: Turn = { id: "first", parentId: null, leafId: null, question: "first?", answer: "ready", status: "complete", askedAt: 1 };
  await store.append(base);
  await appendFile(store.path, '{"broken":');
  await store.append({ ...base, id: "error", answer: "", status: "error", error: "provider details" });
  await store.append({ ...base, id: "second", answer: "kept partial", status: "cancelled" });
  const contents = await readFile(store.path, "utf8");
  assert.doesNotMatch(contents, /provider details/);
  assert.deepEqual((await store.load()).map((turn) => turn.answer), ["ready", "kept partial"]);
});

test("normalizes tool pairs in a detached snapshot without changing original messages", () => {
  const result = (id: string): Message => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "file" }], isError: false, timestamp: 3 });
  const source: Message[] = [assistant([
    { type: "text", text: "visible explanation" },
    { type: "toolCall", id: "ready", name: "read", arguments: {} },
    { type: "toolCall", id: "unfinished", name: "read", arguments: {} },
  ]), result("ready"), result("orphan"), assistant([
    { type: "thinking", thinking: "uncommitted analysis" },
    { type: "toolCall", id: "pending", name: "read", arguments: {} },
  ])];
  const projected = pairToolHistory(source);
  assert.equal(projected.length, 2);
  assert.equal(projected[0].role, "assistant");
  assert.equal(projected[0].content.length, 2);
  assert.equal(source[0].content.length, 3);
  assert.doesNotMatch(JSON.stringify(projected), /unfinished|orphan|pending|uncommitted analysis/);
});

test("keeps wide text within the terminal width and scrolls a bounded answer with arrow keys", () => {
  const turn: Turn = {
    id: "test-answer", parentId: null, leafId: null,
    question: "왜 그런가요? 🧪\nsecond line", askedAt: 1, status: "complete",
    answer: Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1}: 답변 🧪`).join("\n\n"),
  };
  const noop = () => {};
  const panel = new BtwPanel(theme, {
    terminalRows: () => 24, redraw: noop, isBusy: () => false, history: () => [],
    onSelect: noop, onAsk: noop, onCopy: noop, onEscape: noop,
  });
  panel.view(turn);
  panel.focused = true;
  for (const width of [4, 16, 40, 80]) {
    const lines = panel.render(width);
    assert.ok(lines.length <= 10);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
  }
  const top = panel.render(80).join("\n");
  assert.match(top, /Paragraph 1:/);
  assert.match(top, /↑↓ scroll/);
  panel.handleInput("\x1b[A");
  assert.equal(panel.render(80).join("\n"), top);
  panel.handleInput("\x1b[B");
  assert.doesNotMatch(panel.render(80).join("\n"), /Paragraph 1:/);
  panel.handleInput("\x1b[A");
  assert.equal(panel.render(80).join("\n"), top);
});
