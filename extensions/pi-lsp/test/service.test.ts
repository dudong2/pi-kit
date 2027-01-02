import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import piLsp from "../src/pi-lsp.ts";
import { boundedList } from "../src/navigation.ts";
import { NavigationService } from "../src/service.ts";

async function setup(t: TestContext, mode = "", idleMs = 5_000) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-lsp-test-"));
  const logPath = join(cwd, "wire.jsonl");
  const log = async () => (await readFile(logPath, "utf8")).trim().split("\n")
    .map(line => JSON.parse(line) as { event: string; data: unknown; pid: number });
  let spawns = 0;
  const service = new NavigationService({ idleMs, command: async () => {
    spawns++;
    return { executable: process.execPath, args: [fileURLToPath(new URL("./wire.fixture.ts", import.meta.url)), mode] };
  } });
  t.after(async () => {
    await service.dispose();
    await rm(cwd, { recursive: true, force: true });
  });
  const file = "a.ts";
  await writeFile(join(cwd, file), "function work() {}\r\nwork();\r\n");
  return { cwd, service, file, log, logPath, spawns: () => spawns };
}

async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 3_000;
  while (!(await predicate())) {
    if (Date.now() > end) throw new Error("Timed out waiting for condition");
    await delay(20);
  }
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test("extension registers navigation without setup commands or server startup", async () => {
  const names: string[] = [];
  let shutdown: (() => Promise<void>) | undefined;
  piLsp({
    registerCommand: () => assert.fail("the extension must not register a setup command"),
    registerTool: (tool: { name: string }) => { names.push(tool.name); },
    on: (event: string, callback: () => Promise<void>) => {
      assert.equal(event, "session_shutdown");
      shutdown = callback;
    },
  } as unknown as ExtensionAPI);
  assert.deepEqual(names, ["lsp"]);
  await shutdown?.();
});

test("an untrusted lsp tool call cannot start a language server", async () => {
  let registered: ToolDefinition | undefined;
  piLsp({
    registerCommand() {},
    registerTool(tool: ToolDefinition) { registered = tool; },
    on() {},
  } as unknown as ExtensionAPI);
  assert.ok(registered);
  const ctx = { isProjectTrusted: () => false } as ExtensionToolContext;
  await assert.rejects(registered.execute("untrusted", { action: "document_symbols", file: "main.py" }, undefined, undefined, ctx),
    /only starts language servers in trusted projects/);
});

test("only valid source requests start a server; reject escapes, bad positions and ambiguous inputs", async t => {
  const { cwd, service, file, logPath } = await setup(t);
  assert.equal(existsSync(logPath), false);
  const external = await mkdtemp(join(tmpdir(), "pi-lsp-outside-"));
  t.after(() => rm(external, { recursive: true, force: true }));
  await writeFile(join(external, "outside.ts"), "const x = 1;");
  await symlink(join(external, "outside.ts"), join(cwd, "escape.ts"));
  await assert.rejects(service.query(cwd, { action: "hover", file: "escape.ts", line: 1, character: 7 }), /outside/);
  await assert.rejects(service.query(cwd, { action: "hover", file, line: 100, character: 1 }), /outside/);
  await assert.rejects(service.query(cwd, { action: "hover", file, symbol: "work", line: 1, character: 10 }), /either/);
  await writeFile(join(cwd, file), "// 🐈\nfunction work() {}\n");
  await assert.rejects(service.query(cwd, { action: "hover", file, line: 1, character: 5 }), /surrogate/);
  assert.equal(existsSync(logPath), false);
});

test("one server, symbol-based coordinates, bounded config, and no unchanged-file sync", async t => {
  const { cwd, service, file, log, spawns } = await setup(t);
  const [definition, references] = await Promise.all([
    service.query(cwd, { action: "definition", file, symbol: "work" }),
    service.query(cwd, { action: "references", file, line: 2, character: 1 }),
  ]);
  assert.equal(definition, "a.ts:1:10");
  assert.equal(references, "a.ts:1:1\na.ts:2:1");
  assert.equal(spawns(), 1);
  const events = await log();
  assert.equal(events.filter(e => e.event === "open").length, 1);
  assert.equal(events.filter(e => e.event === "change").length, 0);
  assert.deepEqual((events.find(e => e.event === "definition")?.data as { position: unknown }).position, { line: 0, character: 9 });
  assert.match(JSON.stringify(events.find(e => e.event === "references")?.data), /"includeDeclaration":false/);
  const config = JSON.stringify(events.find(e => e.event === "configuration")?.data);
  assert.match(config, /"validate":\{"enable":false\}/);
  assert.match(config, /"useSyntaxServer":"never"/);
  assert.doesNotMatch(JSON.stringify(events.find(e => e.event === "initialize")?.data), /publishDiagnostics|diagnostic/);
});

test("sync changed bytes before querying; ambiguous symbols never choose the first match", async t => {
  const { cwd, service, file, log } = await setup(t);
  const hover = { action: "hover" as const, file, line: 1, character: 10 };
  await service.query(cwd, hover);
  const changed = "function work() {}\nfunction work() {}\n";
  await writeFile(join(cwd, file), changed);
  assert.equal(await service.query(cwd, hover), changed);
  await assert.rejects(service.query(cwd, { action: "references", file, symbol: "work" }), /ambiguous[\s\S]*a\.ts:2:10/);
  const events = await log();
  const change = events.find(e => e.event === "change")?.data as { contentChanges: unknown };
  assert.deepEqual(change.contentChanges, [{ range: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } }, text: changed }]);
  assert.equal(events.some(e => e.event === "references"), false);
});

test("close least recently used documents and restart on refresh", async t => {
  const { cwd, service, file, log } = await setup(t);
  const query = { action: "document_symbols" as const, file };
  assert.match(await service.query(cwd, query), /a\.ts:1:10  work/);
  for (let i = 0; i < 8; i++) {
    const name = `b${i}.ts`;
    await writeFile(join(cwd, name), "function work() {}\n");
    await service.query(cwd, { ...query, file: name });
  }
  const events = await log();
  assert.match(JSON.stringify(events.find(e => e.event === "close")?.data), /a\.ts/);
  const old = events[0].pid;
  await service.query(cwd, { ...query, refresh: true });
  assert.equal(alive(old), false);
  assert.equal((await log()).filter(e => e.event === "initialize").length, 2);
});

test("idle timer starts after a request finishes; an idle server exits and resumes cold", async t => {
  const { cwd, service, file, log } = await setup(t, "slow", 50);
  assert.match(await service.query(cwd, { action: "definition", file, symbol: "work" }), /a\.ts:1:10/);
  const [{ pid }] = await log();
  await until(() => !alive(pid));
  assert.match(await service.query(cwd, { action: "definition", file, symbol: "work" }), /a\.ts:1:10/);
  assert.equal((await log()).filter(e => e.event === "initialize").length, 2);
});

test("abort a live request without preventing reuse; force cleanup if shutdown hangs", async t => {
  const { cwd, service, file, log, logPath } = await setup(t, "hang-on-shutdown");
  const controller = new AbortController();
  const query = { action: "definition" as const, file, line: 1, character: 10 };
  const result = service.query(cwd, query, controller.signal).then(() => null, (error: unknown) => error);
  await until(async () => existsSync(logPath) && (await log()).some(e => e.event === "definition"));
  controller.abort(new Error("cancelled"));
  assert.match(String(await result), /cancelled/);
  assert.match(await service.query(cwd, query), /a\.ts:1:10/);
  const events = await log();
  assert.equal(events.filter(e => e.event === "initialize").length, 1);
  const [{ pid }] = events;
  await service.dispose();
  assert.equal(alive(pid), false);
});

test("select servers by language and root, and evict the least recently used server at the cap", async t => {
  const { cwd, service, log } = await setup(t);
  await writeFile(join(cwd, "app.py"), "def run(): pass\n");
  await writeFile(join(cwd, "main.go"), "package main\n");
  const nested = await mkdtemp(join(cwd, "python-"));
  await writeFile(join(nested, "pyproject.toml"), "[project]\nname = 'nested'\n");
  await writeFile(join(nested, "app.py"), "def nested(): pass\n");
  const hover = (file: string) => service.query(cwd, { action: "hover", file, line: 1, character: 1 });
  await hover("a.ts");
  await hover("app.py");
  await hover("main.go");
  await hover("app.py");
  const opens = (await log()).filter(e => e.event === "open");
  assert.deepEqual(opens.map(e => (e.data as { languageId: string }).languageId), ["typescript", "python", "go"]);
  const [ts, py, go] = opens.map(e => e.pid);
  assert.equal(new Set([ts, py, go]).size, 3);
  await hover(join(nested, "app.py"));
  assert.equal(alive(ts), false);
  assert.ok(alive(py) && alive(go));
  assert.ok(existsSync(join(nested, "wire.jsonl")));
  await service.dispose();
  assert.ok(!alive(py) && !alive(go));
});

test("a first Python references request waits for Pyright source enumeration", async t => {
  const { cwd, service, log } = await setup(t, "python-ready");
  await writeFile(join(cwd, "app.py"), "def greet(): pass\n");
  assert.match(await service.query(cwd, { action: "references", file: "app.py", line: 1, character: 5 }), /^app\.py:/);
  const events = (await log()).map(e => e.event);
  assert.ok(events.indexOf("python-ready") >= 0 && events.indexOf("python-ready") < events.indexOf("references"));
});

test("C source and header queries reuse one server without mandatory build flags", async t => {
  const { cwd, service, log, spawns } = await setup(t);
  await writeFile(join(cwd, "main.c"), "int greet(void) { return 1; }\n");
  await writeFile(join(cwd, "main.h"), "int greet(void);\n");
  for (const file of ["main.c", "main.h"]) {
    assert.match(await service.query(cwd, { action: "hover", file, line: 1, character: 5 }), /int greet/);
  }
  assert.equal(spawns(), 1);
  const opens = (await log()).filter(e => e.event === "open");
  assert.deepEqual(opens.map(e => (e.data as { languageId: string }).languageId), ["c", "c"]);
});

test("Java navigation waits for JDT LS project import", async t => {
  const { cwd, service, log } = await setup(t, "java-ready");
  await writeFile(join(cwd, "Main.java"), "class Main {}\n");
  const result = await service.query(cwd, { action: "hover", file: "Main.java", line: 1, character: 7 });
  assert.match(result, /class Main/);
  const events = await log();
  assert.deepEqual(events.filter(e => ["java-ready", "open", "hover"].includes(e.event)).map(e => e.event), ["java-ready", "open", "hover"]);
  assert.equal((events.find(e => e.event === "open")?.data as { languageId: string }).languageId, "java");
});

test("bound location count and output bytes", () => {
  const text = boundedList(Array.from({ length: 100 }, (_, i) => `a.ts:${i}:1`), "none");
  assert.match(text, /70 more/);
  assert.ok(Buffer.byteLength(boundedList(["🐈".repeat(5_000)], "none")) < 8_192);
});