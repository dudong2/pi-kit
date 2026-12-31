import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext, InputEvent, Theme, ToolDefinition, ToolInfo } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import delegate, { buildWorkers } from "../pi-delegate.ts";
import { approvedPresets, loadPresets, normalizeTasks, resolvePresets } from "../presets.ts";
import { runTasks, selectWorkerTools, workerArgs, type Progress, type Selection } from "../worker.ts";

const selection: Selection = { provider: "example", model: "sample/model", api: "openai-responses", thinking: "high", tools: ["read", "write"] };

function tmp(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-delegate-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function tool(name: string, path: string, source: ToolInfo["sourceInfo"]["source"] = "builtin"): ToolInfo {
  return { name, description: "", parameters: {}, sourceInfo: { path, source, scope: "temporary", origin: "top-level" } } as ToolInfo;
}

function agentFixture(cwd = tmpdir()) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const definitions: ToolDefinition[] = [];
  const pi = {
    on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler),
    registerTool: (tool: ToolDefinition) => { definitions.push(tool); },
    getActiveTools: () => ["read", "write", "delegate"],
    getAllTools: () => [tool("read", "builtin:read"), tool("write", "builtin:write")],
    getThinkingLevel: () => "low",
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd, isIdle: () => true, thinkingLevel: "high", model: { provider: "example", id: "sample/model", api: "openai-responses" },
    modelRegistry: { find: (provider: string, id: string) => provider === "other" && id === "exact/model" ? { provider, id, api: "openai-completions" } : undefined },
  } as unknown as ExtensionContext;
  delegate(pi);
  return {
    pi, ctx, definitions,
    definition: () => definitions[0],
    input: (text: string, source: InputEvent["source"] = "interactive", streamingBehavior?: InputEvent["streamingBehavior"]) =>
      handlers.get("input")!({ text, source, streamingBehavior }, ctx),
    start: (prompt: string) => {
      const promptGuidelines: string[] = [];
      handlers.get("before_agent_start")!({ messageType: "user", prompt, systemPromptOptions: { promptGuidelines } }, ctx);
      return promptGuidelines.join("\n");
    },
    settle: () => handlers.get("agent_settled")!({}, ctx),
    execute: (params: unknown) => definitions[0].execute("id", params, undefined, undefined, ctx as Parameters<ToolDefinition["execute"]>[4]),
  };
}

test("registers only delegate and normalizes single, batch, and mixed calls", () => {
  assert.deepEqual(agentFixture().definitions.map(({ name }) => name), ["delegate"]);
  assert.deepEqual(normalizeTasks({ task: "one" }), [{ task: "one", preset: "current" }]);
  assert.deepEqual(normalizeTasks({ preset: "debugger", task: "one" }), [{ task: "one", preset: "debugger" }]);
  assert.deepEqual(normalizeTasks({ tasks: ["one", { preset: "debugger", task: "two" }, { task: "three" }] }), [
    { task: "one", preset: "current" }, { task: "two", preset: "debugger" }, { task: "three", preset: "current" },
  ]);
  for (const input of [{}, { tasks: [] }, { task: " " }, { tasks: ["two", { task: "" }] }, { task: "one", tasks: ["two"] },
    { preset: "debugger", tasks: ["one"] }, { preset: "bad name", task: "one" }, { task: "one", command: "sh" }]) {
    assert.throws(() => normalizeTasks(input), /provide either task/);
  }
});

test("inherits active core tools and only the installed session_query extension", () => {
  const search = join(tmpdir(), "session-search", "index.ts");
  const tools = [tool("read", "builtin:read"), tool("write", "builtin:write"), tool("bash", "builtin:bash"),
    tool("edit", join(tmpdir(), "custom-edit.ts"), "local"), tool("session_query", search, "local"),
    tool("delegate", join(tmpdir(), "pi-delegate.ts"), "local"), tool("tool_search", "builtin:tool_search")];
  assert.deepEqual(selectWorkerTools(["read", "write", "edit", "delegate", "tool_search", "session_query"], tools),
    { names: ["read", "write", "session_query"], searchExtension: search });
  assert.deepEqual(selectWorkerTools(["read"], tools), { names: ["read"], searchExtension: undefined });
  assert.deepEqual(selectWorkerTools(["session_query"], [tool("session_query", "sdk:session_query", "sdk")]),
    { names: [], searchExtension: undefined });
});

test("builds isolated Pi arguments and selects exact models and thinking levels", () => {
  const search = join(tmpdir(), "session-search", "index.ts");
  const args = workerArgs({ ...selection, tools: ["write", "session_query"] }, search);
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  for (const flag of ["--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates"]) assert.ok(args.includes(flag));
  assert.equal(value("--provider"), "example");
  assert.equal(value("--model"), "sample/model");
  assert.equal(value("--thinking"), "high");
  assert.equal(value("--tools"), "write,session_query");
  assert.ok(value("--extension").endsWith("pi-delegate.ts"));
  assert.equal(args[args.lastIndexOf("--extension") + 1], search);
  assert.ok(workerArgs({ ...selection, tools: [] }).includes("--no-tools"));

  const { pi, ctx } = agentFixture();
  const tasks = normalizeTasks({ tasks: ["one", { task: "two", preset: "reviewer" }, { task: "three", preset: "external" }] });
  const workers = buildWorkers(tasks, [undefined, { model: "other/exact/model", thinking: "low", prompt: "Review only." },
    { command: "omp", args: ["--print", "; literal"] }], pi, ctx);
  assert.deepEqual(workers[0].selection, selection);
  assert.deepEqual(workers[1].selection, { ...selection, provider: "other", model: "exact/model", thinking: "low", api: "openai-completions" });
  assert.equal(workers[1].prompt, "Review only.");
  assert.deepEqual(workers[2], { task: "three", preset: "external", file: "omp", args: ["--print", "; literal"], cwd: ctx.cwd, prompt: undefined });
  assert.throws(() => buildWorkers([tasks[1]], [{ model: "other/fuzzy" }], pi, ctx), /no exact Pi model other\/fuzzy/);
});

test("loads named presets only when needed and rejects invalid or reserved config", (t) => {
  const path = join(tmp(t), "delegate.json");
  assert.equal(loadPresets(path).size, 0);
  const current = normalizeTasks({ task: "one" });
  assert.deepEqual(resolvePresets(current, new Set(["debugger"]), () => assert.fail("current should not read config")), [undefined]);
  const named = normalizeTasks({ tasks: ["one", { task: "two", preset: "debugger" }] });
  assert.throws(() => resolvePresets(named, new Set(), () => assert.fail("unapproved should not read config")), /requires @delegate debugger/);
  assert.throws(() => resolvePresets(named, new Set(["debugger"]), () => loadPresets(path)), /unknown preset debugger/);

  const debuggerPreset = { command: "omp", args: ["--print"] };
  writeFileSync(path, JSON.stringify({ presets: { debugger: debuggerPreset, reviewer: { model: "example/sample/model", thinking: "high", prompt: "Review only" } } }));
  assert.deepEqual(resolvePresets(named, new Set(["debugger"]), () => loadPresets(path)), [undefined, debuggerPreset]);
  for (const bad of ["null", "{", '{"presets":[]}', '{"presets":{"current":{}}}', '{"presets":{"wrong name":{}}}',
    '{"presets":{"bad":{"model":"fuzzy"}}}', '{"presets":{"bad":{"thinking":"unsupported"}}}',
    '{"presets":{"bad":{"command":"./repo-executable"}}}', '{"presets":{"bad":{"command":"omp","thinking":"high"}}}']) {
    writeFileSync(path, bad);
    assert.throws(() => loadPresets(path), /delegate:/, bad);
  }
});

test("accepts directives only on the first line and binds approvals to the starting direct request", async () => {
  const prompt = "@delegate debugger writer debugger\r\nRun the approved work.";
  assert.deepEqual(approvedPresets(prompt), ["debugger", "writer"]);
  for (const invalid of ["Request\n@delegate debugger", "```\n@delegate debugger\n```", "Not @delegate debugger", "@delegate debugger, writer"]) {
    assert.deepEqual(approvedPresets(invalid), []);
  }
  const fixture = agentFixture();
  const named = () => fixture.execute({ task: "one", preset: "debugger" });
  await assert.rejects(named, /requires @delegate debugger/);
  fixture.input(prompt, "extension");
  assert.equal(fixture.start(prompt), "");
  await assert.rejects(named, /requires @delegate debugger/);
  fixture.input(prompt, "interactive", "steer");
  assert.equal(fixture.start(prompt), "");
  fixture.input(prompt, "rpc");
  assert.equal(fixture.start("Unrelated request"), "");
  fixture.input(prompt, "rpc");
  assert.match(fixture.start(prompt), /explicitly allows these delegate presets: debugger, writer/);
  await assert.rejects(() => fixture.execute({ task: "one", preset: "other" }), /requires @delegate other/);
  fixture.settle();
  await assert.rejects(named, /requires @delegate debugger/);
  assert.equal(fixture.start(prompt), "");
});

test("the tool executes approved commands and never starts a partially valid batch", async (t) => {
  const cwd = tmp(t);
  const dir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  t.after(() => { if (dir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = dir; });
  writeFileSync(join(cwd, "delegate.json"), JSON.stringify({ presets: {
    writer: { command: process.execPath, args: ["--input-type=module", "--eval", commandFixture, "a literal ; argument"], prompt: "Preset instructions test." },
  } }));
  const fixture = agentFixture(cwd);
  const prompt = "@delegate writer missing\nRun the named work.";
  fixture.input(prompt);
  fixture.start(prompt);
  const writer = { preset: "writer", task: "normal" };
  await assert.rejects(() => fixture.execute({ tasks: [writer, { task: "other", preset: "missing" }] }), /unknown preset missing/);
  assert.ok(!existsSync(join(cwd, "normal.prompt")));
  await assert.rejects(() => fixture.execute({ tasks: [writer, { task: "other", preset: "unapproved" }] }), /requires @delegate unapproved/);
  assert.ok(!existsSync(join(cwd, "normal.prompt")));
  const result = await fixture.execute({ ...writer, context: "Pass this decision." });
  assert.equal(result.isError, false);
  assert.deepEqual(result.structuredContent, [{ ...writer, status: "success", output: "worker stdout: a literal ; argument" }]);
  const received = readFileSync(join(cwd, "normal.prompt"), "utf8");
  assert.match(received, /Preset instructions:\nPreset instructions test\./);
  assert.match(received, /Shared context from the parent:\nPass this decision\./);
  assert.match(received, /Assigned task:\nnormal$/);
});

test("the tool card shows shared context, progress, worker status and named presets", () => {
  const { renderCall, renderResult } = agentFixture().definition();
  assert.ok(renderCall && renderResult);
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
  const args = { context: "Use the shared fixtures.\nDo not modify the existing workspace.", tasks: [
    "Run the Pi Tiny tests.\nKeep reports out of Git.", { task: "Run the BTW tests.", preset: "debugger" },
  ] };
  const ctx = { args, argsComplete: true, expanded: false } as Parameters<typeof renderCall>[2];
  const width = 48;
  const compact = renderCall(args, theme, ctx).render(width);
  assert.match(compact.join("\n"), /Shared context: Use the shared fixtures/);
  assert.ok(compact.every((line) => visibleWidth(line) <= width));
  const full = renderCall(args, theme, { ...ctx, expanded: true }).render(width).map((line) => line.trimEnd()).join("\n");
  assert.match(full, /Use the shared fixtures\.\nDo not modify the existing workspace\./);

  const tasks = normalizeTasks(args);
  const renderProgress = (elapsedMs: number, workerStatuses: Progress["workerStatuses"], completed: number, expanded = false) =>
    renderResult({ content: [], details: { completed, total: 2, seconds: 0, elapsedMs, workerStatuses, tasks } },
      { expanded, isPartial: true }, theme, ctx).render(width);
  const first = renderProgress(0, ["running", "running"], 0);
  const next = renderProgress(125, ["success", "running"], 1);
  assert.match(first[0], /⠋ 0\/2 finished/);
  assert.match(next[0], /⠙ 1\/2 finished/);
  assert.match(next[1], /1\. \[success\] Run the Pi Tiny tests/);
  assert.match(next[2], /2\. \[running\] \(debugger\) Run the BTW tests/);
  assert.ok(next.every((line) => visibleWidth(line) <= width));
  assert.match(renderProgress(250, ["success", "running"], 1, true).join("\n"), /Keep reports out of Git/);

  const results = [{ ...tasks[0], status: "failed", output: "Worker could not start." }];
  const saved = renderResult({ content: [], details: { completed: 1, total: 1, seconds: 2, elapsedMs: 2000, workerStatuses: ["failed"], tasks: [tasks[0]], results } },
    { expanded: true, isPartial: false }, theme, ctx).render(width).join("\n");
  assert.match(saved, /1\/1 finished · 2s · 1 failed/);
  assert.match(saved, /Worker could not start/);
  const rejected = renderResult({ content: [{ type: "text", text: "Tool was blocked." }], details: undefined },
    { expanded: false, isPartial: false }, theme, ctx).render(width).join("\n");
  assert.match(rejected, /Tool was blocked/);
});

// Process fixtures for lifecycle and protocol tests, not E2E substitutes.
const piFixture = String.raw`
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

const commandFixture = String.raw`
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
process.stdin.setEncoding('utf8');
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const task = prompt.split('Assigned task:\n').at(-1);
writeFileSync(task + '.prompt', prompt);
if (task === 'command-error') {
  process.stderr.write('external runner denied permission\n');
  process.stdout.write('partial result');
  process.exitCode = 1;
} else if (task === 'long') {
  process.stdout.write('x'.repeat(40_000) + '\nlast line');
} else if (task === 'hold-child') {
  const child = spawn(process.execPath, ['--input-type=module', '--eval',
    "import { writeFileSync } from 'node:fs'; process.on('SIGTERM', () => { writeFileSync('child.terminated', 'SIGTERM'); process.exit(); }); writeFileSync('child.ready', 'yes'); setInterval(() => {}, 1000);"
  ], { stdio: 'inherit' });
  process.on('SIGTERM', () => {}); // Wait for the child to prove it received the signal too.
  child.on('exit', () => process.exit(143));
} else {
  process.stdout.write('worker stdout: ' + process.argv[1]);
}
`;

function worker(t: TestContext) {
  const cwd = tmp(t);
  return { cwd, file: process.execPath, args: ["--input-type=module", "--eval", piFixture], selection, preset: "current" };
}

function jobs(base: ReturnType<typeof worker>, tasks: string[]) {
  return tasks.map((task) => ({ ...base, task }));
}

test("starts all five tasks, delivers their context over stdin, and returns results in input order", async (t) => {
  const child = worker(t);
  const tasks = Array.from({ length: 5 }, (_, i) => `batch-${i}`);
  const updates: number[] = [];
  const { results } = await runTasks(jobs(child, tasks), "Keep the old flag for compatibility.", undefined, ({ completed }) => updates.push(completed));
  assert.deepEqual(results.map(({ task }) => task), tasks);
  assert.deepEqual(results.map(({ status, output }) => [status, output]), tasks.map((_, i) => ["success", `done ${i}\u2028계속`]));
  assert.deepEqual([...new Set(updates)], [0, 1, 2, 3, 4, 5]);
  assert.equal(readFileSync(join(child.cwd, "order"), "utf8").trim().split("\n").at(-1), "0");
  assert.match(readFileSync(join(child.cwd, "batch-0.ready"), "utf8"), /Shared context from the parent:\nKeep the old flag for compatibility\./);
});

test("keeps successful siblings and reports both protocols' failures and truncation", async (t) => {
  const child = worker(t);
  const external = { ...child, selection: undefined, preset: "debugger", args: ["--input-type=module", "--eval", commandFixture, "argument"] };
  const { results } = await runTasks([
    ...jobs(child, ["error", "retry", "length", "startup", "ok"]),
    ...["command-error", "long", "normal"].map((task) => ({ ...external, task })),
    { ...external, file: join(child.cwd, "not-a-command"), task: "missing" },
  ]);
  assert.deepEqual(results.map(({ status }) => status), ["failed", "success", "failed", "failed", "success", "failed", "success", "success", "failed"]);
  assert.equal(results[0].output, "provider rate limit");
  assert.equal(results[1].output, "recovered");
  assert.match(results[2].output, /token limit[\s\S]+partial text/);
  assert.equal(results[3].output, "cannot load provider");
  assert.deepEqual(results[5], { preset: "debugger", task: "command-error", status: "failed", output: "external runner denied permission\n\npartial result" });
  assert.match(results[6].output, /^\[Earlier worker output truncated\]/);
  assert.match(results[6].output, /last line$/);
  assert.match(results[7].output, /worker stdout: argument/);
  assert.match(results[8].output, /ENOENT/);
});

test("reports fast workers settling while a slower worker is still running", async (t) => {
  const updates: Progress[] = [];
  const result = await runTasks(jobs(worker(t), ["slow-ok", "error", "ok"]), undefined, undefined, (status) => updates.push(status));
  assert.deepEqual(updates[0].workerStatuses, ["running", "running", "running"]);
  assert.ok(updates.some(({ workerStatuses }) => workerStatuses[0] === "running" && workerStatuses[1] === "failed" && workerStatuses[2] === "success"));
  assert.ok(updates.some(({ elapsedMs, workerStatuses }) => elapsedMs >= 125 && workerStatuses[0] === "running"));
  assert.deepEqual(result.workerStatuses, ["success", "failed", "success"]);
});

test("propagates cancellation to live workers and preserves already finished results", async (t) => {
  const child = worker(t);
  const controller = new AbortController();
  const ready = ["hold-a", "hold-b"];
  const pending = runTasks(jobs(child, [...ready, "ok"]), undefined, controller.signal, ({ completed }) => {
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
  const notStarted = await runTasks(jobs(child, ["hold-c"]), undefined, controller.signal);
  assert.equal(notStarted.results[0].status, "cancelled");
  assert.ok(!existsSync(join(child.cwd, "hold-c.ready")));
});

test("cancels command descendants in the same POSIX process group", { skip: process.platform === "win32" }, async (t) => {
  const child = worker(t);
  const controller = new AbortController();
  const external = { ...child, selection: undefined, preset: "writer", task: "hold-child", args: ["--input-type=module", "--eval", commandFixture] };
  const watchdog = setTimeout(() => controller.abort(), 5000);
  try {
    const { results } = await runTasks([external], undefined, controller.signal, () => {
      if (existsSync(join(child.cwd, "child.ready"))) controller.abort();
    });
    assert.equal(results[0].status, "cancelled");
    assert.equal(readFileSync(join(child.cwd, "child.terminated"), "utf8"), "SIGTERM");
  } finally {
    clearTimeout(watchdog);
  }
});
