import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand, Theme, ToolDefinition, ToolInfo } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import parallel, { runTasks, selectWorkerTools, workerArgs } from "../pi-parallel.ts";

const selection = { provider: "example", model: "sample/model", api: "openai-responses", thinking: "high" as const, tools: ["read", "write"] };

function tool(name: string, path: string, source: ToolInfo["sourceInfo"]["source"] = "builtin"): ToolInfo {
  return { name, description: "", parameters: {}, sourceInfo: { path, source, scope: "temporary", origin: "top-level" } } as ToolInfo;
}

test("inherits active core tools and only the installed session_query extension", () => {
  const search = join(tmpdir(), "session-search", "index.ts");
  const tools = [tool("read", "builtin:read"), tool("write", "builtin:write"), tool("bash", "builtin:bash"),
    tool("edit", join(tmpdir(), "custom-edit.ts"), "local"), tool("session_query", search, "local"),
    tool("parallel", join(tmpdir(), "pi-parallel.ts"), "local"), tool("tool_search", "builtin:tool_search")];
  assert.deepEqual(selectWorkerTools(["read", "write", "edit", "parallel", "tool_search", "session_query"], tools),
    { names: ["read", "write", "session_query"], searchExtension: search });
  assert.deepEqual(selectWorkerTools(["read"], tools), { names: ["read"], searchExtension: undefined });
  assert.deepEqual(selectWorkerTools(["session_query"], [tool("session_query", "sdk:session_query", "sdk")]),
    { names: [], searchExtension: undefined });
});

test("builds isolated Pi arguments with the provider, full model ID, thinking, and exact tool selection", () => {
  const search = join(tmpdir(), "session-search", "index.ts");
  const args = workerArgs({ ...selection, tools: ["write", "session_query"] }, search);
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  for (const flag of ["--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates"]) assert.ok(args.includes(flag));
  assert.equal(value("--provider"), "example");
  assert.equal(value("--model"), "sample/model");
  assert.equal(value("--thinking"), "high");
  assert.equal(value("--tools"), "write,session_query");
  assert.ok(value("--extension").endsWith("pi-parallel.ts"));
  assert.equal(args[args.lastIndexOf("--extension") + 1], search);
  assert.ok(workerArgs({ ...selection, tools: [] }).includes("--no-tools"));
});

function commandFixture() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const commands = new Map<string, RegisteredCommand["handler"]>();
  const prompts: Array<{ text: string; options: unknown }> = [];
  const notices: string[] = [];
  let idle = true;
  let active = ["parallel"];
  let definition: ToolDefinition | undefined;
  const ctx = { isIdle: () => idle, ui: { notify: (text: string) => notices.push(text) } } as unknown as ExtensionCommandContext;
  parallel({
    on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler),
    registerCommand: (name: string, command: RegisteredCommand) => commands.set(name, command.handler),
    registerTool: (tool: ToolDefinition) => { definition = tool; },
    getActiveTools: () => active,
    sendUserMessage: (text: string, options: unknown) => prompts.push({ text, options }),
  } as unknown as ExtensionAPI);
  return {
    prompts, notices,
    definition: () => definition!,
    setIdle: (value: boolean) => { idle = value; },
    setActive: (value: string[]) => { active = value; },
    send: (args: string) => commands.get("parallel")!(args, ctx),
    start: (prompt: string) => {
      const promptGuidelines: string[] = [];
      handlers.get("before_agent_start")!({ messageType: "user", prompt, systemPromptOptions: { promptGuidelines } }, ctx);
      return promptGuidelines.join("\n");
    },
    tool: (toolName: string, input = {}) => handlers.get("tool_call")!({ toolName, input }, ctx),
    settle: (aborted = false) => handlers.get("agent_settled")!({ aborted }, ctx),
  };
}

test("/parallel plans from natural language and allows prerequisites before dispatch", async () => {
  const pi = commandFixture();
  const request = "Run the Pi Tiny and BTW tests using the versions we discussed.";
  assert.equal(pi.start("Run the tests"), "");
  assert.equal(pi.tool("bash"), undefined);
  await pi.send(request);
  assert.deepEqual(pi.prompts, [{ text: `/parallel ${request}`, options: { expandPromptTemplates: false } }]);
  const guideline = pi.start(pi.prompts[0].text);
  assert.match(guideline, /necessary sequential prerequisites before dispatching work/);
  assert.match(guideline, /current conversation.*shared context and at least two independent/);
  assert.match(guideline, /Call parallel for that independent work/);
  assert.equal(pi.tool("read"), undefined);
  assert.equal(pi.tool("session_query"), undefined);
  assert.equal(pi.tool("todo", { action: "create", tasks: [{ subject: "Plan the work" }] }), undefined);
  assert.equal(pi.tool("bash", { command: "npm ci" }), undefined);
  assert.equal(pi.tool("edit", { path: "shared-fixture.json", edits: [] }), undefined);
  assert.match(String((pi.tool("parallel", { tasks: ["one"] }) as { reason: string }).reason), /at least two/);
  assert.equal(pi.tool("parallel", { context: "versions in the conversation", tasks: ["Test Pi Tiny", "Test BTW"] }), undefined);
  pi.settle();
  assert.deepEqual(pi.notices, ["No parallel workers were started."]);
  assert.equal(pi.start("Continue normally"), "");
  assert.equal(pi.tool("bash"), undefined);
  assert.equal(pi.tool("parallel", { tasks: ["one"] }), undefined);
});

test("/parallel does not start a model turn for an empty request, a busy session, or an inactive tool", async () => {
  const pi = commandFixture();
  await pi.send("  ");
  pi.setIdle(false);
  await pi.send("Run the tests");
  pi.setIdle(true);
  pi.setActive([]);
  await pi.send("Run the tests");
  assert.deepEqual(pi.prompts, []);
  assert.match(pi.notices[0], /Usage: \/parallel/);
  assert.match(pi.notices[1], /current turn/);
  assert.match(pi.notices[2], /Enable the parallel tool/);
});

test("the tool card shows the shared plan, changing progress frames and worker statuses", () => {
  const { renderCall, renderResult } = commandFixture().definition();
  assert.ok(renderCall && renderResult);
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
  const args = { context: "Use the shared fixtures.\nDo not modify the existing workspace.", tasks: ["Run the Pi Tiny tests.\nKeep the generated reports out of Git.", "Run the BTW tests."] };
  const ctx = { args, argsComplete: true, expanded: false } as Parameters<typeof renderCall>[2];
  const width = 48;
  const compact = renderCall(args, theme, ctx).render(width);
  assert.match(compact.join("\n"), /Shared context: Use the shared fixtures/);
  assert.ok(compact.every((line) => visibleWidth(line) <= width));
  const full = renderCall(args, theme, { ...ctx, expanded: true }).render(width).map((line) => line.trimEnd()).join("\n");
  assert.match(full, /Use the shared fixtures\.\nDo not modify the existing workspace\./);

  const renderProgress = (elapsedMs: number, workerStatuses: string[], completed: number, expanded = false) =>
    renderResult({ content: [], details: { completed, total: 2, seconds: 0, elapsedMs, workerStatuses } },
      { expanded, isPartial: true }, theme, ctx).render(width);
  const first = renderProgress(0, ["running", "running"], 0);
  const next = renderProgress(125, ["success", "running"], 1);
  assert.match(first[0], /⠋ 0\/2 finished/);
  assert.match(next[0], /⠙ 1\/2 finished/);
  assert.match(next[1], /1\. \[success\] Run the Pi Tiny tests/);
  assert.match(next[2], /2\. \[running\] Run the BTW tests/);
  assert.ok(next.every((line) => visibleWidth(line) <= width));
  assert.match(renderProgress(250, ["success", "running"], 1, true).join("\n"), /Keep the generated reports out of Git/);

  const results = [{ task: args.tasks[0], status: "failed", output: "Worker could not start." }];
  const saved = renderResult({ content: [], details: { completed: 1, total: 1, seconds: 2, results } },
    { expanded: true, isPartial: false }, theme, ctx).render(width).join("\n");
  assert.match(saved, /1\/1 finished · 2s · 1 failed/);
  assert.match(saved, /Worker could not start/);
  const rejected = renderResult({ content: [{ type: "text", text: "Tool was blocked." }], details: undefined },
    { expanded: false, isPartial: false }, theme, ctx).render(width).join("\n");
  assert.match(rejected, /Tool was blocked/);
});

// Process fixture for lifecycle/JSONL tests. End-to-end checks use the actual Pi CLI.
const fixture = String.raw`
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
process.stdin.setEncoding('utf8');
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const task = prompt.split('Assigned task:\n').at(-1);
const emit = (stopReason, text, errorMessage) => {
  const event = JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason, errorMessage,
    content: [{ type: 'thinking', thinking: 'do not return' }, { type: 'text', text }] } });
  process.stdout.write(event.slice(0, 17));
  process.stdout.write(event.slice(17) + '\n');
};
if (task.startsWith('hold-')) {
  process.on('SIGTERM', () => { writeFileSync(task + '.terminated', 'SIGTERM'); process.exit(143); });
  writeFileSync(task + '.ready', 'ready');
  setInterval(() => {}, 1000);
} else if (task.startsWith('batch-')) {
  writeFileSync(task + '.ready', prompt);
  const num = Number(task.slice(-1));
  const peers = [0, 1, 2, 3, 4];
  for (let i = 0; i < 200 && !peers.every(n => existsSync('batch-' + n + '.ready')); i++) await delay(10);
  if (!peers.every(n => existsSync('batch-' + n + '.ready'))) process.exit(2);
  if (num === 0) {
    for (let i = 0; i < 200 && !peers.slice(1).every(n => existsSync('batch-' + n + '.done')); i++) await delay(10);
  }
  appendFileSync('order', num + '\n');
  writeFileSync(task + '.done', 'done');
  emit('stop', 'done ' + num + '\u2028계속');
} else if (task === 'slow-ok') {
  await delay(450);
  emit('stop', 'done slow');
} else if (task === 'error') {
  emit('error', '', 'provider rate limit'); // Pi JSON mode can exit zero for this.
} else if (task === 'length') {
  emit('length', 'partial text');
} else if (task === 'startup') {
  process.stderr.write('cannot load provider\n');
  process.exitCode = 1;
} else if (task === 'retry') {
  emit('error', '', 'temporary error');
  emit('stop', 'recovered');
} else {
  emit('stop', 'done');
}
`;

function worker(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-parallel-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return { cwd, file: process.execPath, args: ["--input-type=module", "--eval", fixture], selection };
}

test("starts all five tasks, delivers their context over stdin, and returns results in input order", async (t) => {
  const child = worker(t);
  const tasks = Array.from({ length: 5 }, (_, i) => `batch-${i}`);
  const updates: number[] = [];
  const { results } = await runTasks(child, tasks, "Keep the old flag for compatibility.", undefined, ({ completed }) => updates.push(completed));
  assert.deepEqual(results.map(({ task }) => task), tasks);
  assert.deepEqual(results.map(({ status, output }, i) => [status, output]), tasks.map((_, i) => ["success", `done ${i}\u2028계속`]));
  assert.deepEqual([...new Set(updates)], [0, 1, 2, 3, 4, 5]);
  assert.equal(readFileSync(join(child.cwd, "order"), "utf8").trim().split("\n").at(-1), "0");
  assert.match(readFileSync(join(child.cwd, "batch-0.ready"), "utf8"), /Shared context from the parent:\nKeep the old flag for compatibility\./);
});

test("keeps successful siblings and reports startup errors, assistant failures, and truncation", async (t) => {
  const child = worker(t);
  const { results } = await runTasks(child, ["error", "retry", "length", "startup", "ok"]);
  assert.deepEqual(results.map(({ status }) => status), ["failed", "success", "failed", "failed", "success"]);
  assert.equal(results[0].output, "provider rate limit");
  assert.equal(results[1].output, "recovered");
  assert.match(results[2].output, /token limit[\s\S]+partial text/);
  assert.equal(results[3].output, "cannot load provider");
  const missing = await runTasks({ ...child, file: join(child.cwd, "not-a-command") }, ["ok"]);
  assert.equal(missing.results[0].status, "failed");
  assert.match(missing.results[0].output, /ENOENT/);
});

test("reports fast workers settling while a slower worker is still running", async (t) => {
  const updates: Array<{ workerStatuses?: string[]; elapsedMs?: number }> = [];
  const result = await runTasks(worker(t), ["slow-ok", "error", "ok"], undefined, undefined, (status) => updates.push(status));
  assert.deepEqual(updates[0].workerStatuses, ["running", "running", "running"]);
  assert.ok(updates.some(({ workerStatuses }) =>
    workerStatuses?.[0] === "running" && workerStatuses[1] === "failed" && workerStatuses[2] === "success"));
  assert.ok(updates.some(({ elapsedMs, workerStatuses }) => (elapsedMs ?? 0) >= 125 && workerStatuses?.[0] === "running"));
  assert.deepEqual(result.workerStatuses, ["success", "failed", "success"]);
});

test("propagates cancellation to every live worker and preserves already finished results", async (t) => {
  const child = worker(t);
  const controller = new AbortController();
  const ready = ["hold-a", "hold-b"];
  const pending = runTasks(child, [...ready, "ok"], undefined, controller.signal, ({ completed }) => {
    if (completed === 1 && ready.every((task) => existsSync(join(child.cwd, `${task}.ready`)))) controller.abort();
  });
  const watchdog = setTimeout(() => controller.abort(), 5000);
  try {
    const { results } = await pending;
    assert.deepEqual(results.map(({ status }) => status), ["cancelled", "cancelled", "success"]);
    for (const task of ready) assert.equal(readFileSync(join(child.cwd, `${task}.terminated`), "utf8"), "SIGTERM");
  } finally {
    clearTimeout(watchdog);
  }
  const notStarted = await runTasks(child, ["hold-c"], undefined, controller.signal);
  assert.equal(notStarted.results[0].status, "cancelled");
  assert.ok(!existsSync(join(child.cwd, "hold-c.ready")));
});
