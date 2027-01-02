import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { projectRoot, serverSettings, sourceLanguage } from "../src/adapters.ts";
import { javaCommand } from "../src/java.ts";
import { resolveCommand } from "../src/resolve.ts";

function env(t: TestContext, values: Record<string, string | undefined>) {
  const previous = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]));
  const apply = (vars: typeof values) => {
    for (const [name, value] of Object.entries(vars)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(values);
  t.after(() => apply(previous));
}

async function tempDir(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-lsp-adapter-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

test("nested Python config and virtualenv configure analysis without excluding dependencies", async t => {
  const root = await tempDir(t);
  env(t, { PI_LSP_PYTHON: undefined, VIRTUAL_ENV: undefined });
  const packageDir = join(root, "python-app");
  const venvBin = join(packageDir, ".venv", "bin");
  const pythonPath = join(venvBin, "python");
  await mkdir(venvBin, { recursive: true });
  await writeFile(join(packageDir, "pyrightconfig.json"), "{}");
  await writeFile(pythonPath, "", { mode: 0o755 });
  const file = join(packageDir, "src", "main.py");
  const { adapter, languageId } = sourceLanguage(file);
  assert.equal(languageId, "python");
  assert.equal(await projectRoot(adapter, root, file), packageDir);
  assert.deepEqual((await serverSettings(adapter, packageDir)).settings, {
    python: { pythonPath, analysis: { diagnosticMode: "openFilesOnly", typeCheckingMode: "off" } },
  });
});

test("Go uses go.work over the closest module unless workspace mode is off", async t => {
  const root = await tempDir(t);
  env(t, { GOWORK: undefined });
  const moduleDir = join(root, "a", "b");
  await mkdir(moduleDir, { recursive: true });
  await writeFile(join(root, "go.mod"), "module example.org/root\n");
  await writeFile(join(moduleDir, "go.mod"), "module example.org/b\n");
  const file = join(moduleDir, "main.go");
  const { adapter } = sourceLanguage(file);
  assert.equal(await projectRoot(adapter, root, file), moduleDir);
  await writeFile(join(root, "go.work"), "use ./a/b\n");
  assert.equal(await projectRoot(adapter, root, file), root);
  process.env.GOWORK = "off";
  assert.equal(await projectRoot(adapter, root, file), moduleDir);
  assert.deepEqual((await serverSettings(adapter, root)).initializationOptions, { diagnosticsTrigger: "Save", staticcheck: false });
});

test("Java finds the outer build root without crossing the Pi working directory", async t => {
  const root = await tempDir(t);
  const project = join(root, "project");
  const module = join(project, "module");
  await mkdir(module, { recursive: true });
  await writeFile(join(project, "settings.gradle.kts"), "include(\"module\")");
  await writeFile(join(module, "build.gradle.kts"), "");
  const file = join(module, "src", "Main.java");
  const { adapter, languageId } = sourceLanguage(file);
  assert.equal(languageId, "java");
  assert.equal(await projectRoot(adapter, root, file), project);
  assert.equal(await projectRoot(adapter, module, file), module);
  assert.equal(await projectRoot(adapter, root, join(root, "Loose.java")), root);
  assert.deepEqual((await serverSettings(adapter, project)).initializationOptions, {
    workspaceFolders: [pathToFileURL(project).href],
  });
});

test("C files and headers use the closest C build metadata, or the working directory", async t => {
  const cwd = await tempDir(t);
  const project = join(cwd, "project");
  const source = join(project, "src");
  await mkdir(source, { recursive: true });
  const file = join(source, "main.c");
  const header = join(source, "main.h");
  const { adapter, languageId } = sourceLanguage(file);
  assert.equal(languageId, "c");
  assert.deepEqual(sourceLanguage(header), { adapter, languageId });
  assert.throws(() => sourceLanguage("main.cpp"), /supports/);
  assert.equal(await projectRoot(adapter, cwd, file), cwd);
  await writeFile(join(project, "compile_flags.txt"), "-std=c17\n");
  assert.equal(await projectRoot(adapter, cwd, file), project);
  assert.equal(await projectRoot(adapter, cwd, header), project);
  assert.equal(await projectRoot(adapter, source, file), source);
});

test("missing tools report manual setup without invoking installers or downloading", async t => {
  const home = await tempDir(t);
  const marker = join(home, "installer-called");
  env(t, { HOME: home, XDG_DATA_HOME: home, PATH: home,
    PI_LSP_VTSLS: undefined, PI_LSP_PYRIGHT: undefined, PI_LSP_GOPLS: undefined, PI_LSP_CLANGD: undefined,
    GOBIN: undefined, GOPATH: undefined, PI_LSP_JDTLS_HOME: undefined });
  const installer = `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called');\n`;
  await writeFile(join(home, "npm"), installer, { mode: 0o755 });
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("lsp must not download a missing tool"));
  const mustInstall = (file: string, expected: RegExp) => assert.rejects(resolveCommand(sourceLanguage(file).adapter), expected);
  await mustInstall("main.ts", /vtsls was not found on PATH[\s\S]*npm install -g @vtsls\/language-server/);
  await mustInstall("main.py", /pyright-langserver was not found on PATH[\s\S]*npm install -g pyright/);
  await mustInstall("main.c", /clangd was not found on PATH.*https:\/\/clangd\.llvm\.org\/installation.*PI_LSP_CLANGD/);
  await mustInstall("main.go", /go was not found on PATH.*https:\/\/go.dev\/doc\/install[\s\S]*go install golang.org\/x\/tools\/gopls@latest/);
  await writeFile(join(home, "gopls"), "", { mode: 0o755 });
  await assert.rejects(resolveCommand(sourceLanguage("main.go").adapter), (error: Error) =>
    error.message.includes("https://go.dev/doc/install") && !error.message.includes("go install"));
  await rm(join(home, "gopls"));
  await writeFile(join(home, "go"), installer, { mode: 0o755 });
  await mustInstall("main.go", /gopls was not found on PATH[\s\S]*go install golang.org\/x\/tools\/gopls@latest[\s\S]*Add the directory containing gopls to PATH/);
  await mustInstall("Main.java", /Eclipse JDT LS was not found on PATH[\s\S]*download\.eclipse\.org\/jdtls\/milestones[\s\S]*PI_LSP_JDTLS_HOME=\/absolute\/path\/to\/jdtls pi/);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(join(home, "pi-lsp")), false);
});

test("an archive without Java reports a JDK download page and path setup", async () => {
  await assert.rejects(javaCommand({ kind: "archive", home: "", config: "", jar: "" }, undefined),
    /Java was not found.*https:\/\/adoptium\.net\/temurin\/releases\/.*JAVA_HOME/);
});

test("a user-local server is discovered only if its directory is on PATH", async t => {
  const home = await tempDir(t);
  const globalBin = join(home, "npm-bin");
  const localBin = join(home, ".local", "bin");
  await mkdir(globalBin);
  await mkdir(localBin, { recursive: true });
  const executable = join(globalBin, "vtsls");
  const local = join(localBin, "vtsls");
  await writeFile(executable, "", { mode: 0o755 });
  await writeFile(local, "", { mode: 0o755 });
  env(t, { HOME: home, XDG_DATA_HOME: home, PATH: globalBin, PI_LSP_VTSLS: undefined });
  const { adapter } = sourceLanguage("main.ts");
  assert.equal((await resolveCommand(adapter)).executable, executable);
  await rm(executable);
  await assert.rejects(resolveCommand(adapter), /vtsls was not found on PATH/);
  process.env.PATH = localBin;
  assert.equal((await resolveCommand(adapter)).executable, local);
});

test("a configured executable is reused even when npm is unavailable", async t => {
  const home = await tempDir(t);
  const executable = join(home, "pyright-langserver");
  await writeFile(executable, "", { mode: 0o755 });
  env(t, { HOME: home, XDG_DATA_HOME: home, PATH: "", PI_LSP_PYRIGHT: executable });
  const adapter = sourceLanguage("main.py").adapter;
  assert.deepEqual(await resolveCommand(adapter), { executable, args: ["--stdio"] });
  assert.equal(existsSync(join(home, "pi-lsp")), false);
});

test("gopls uses installed Go without allowing toolchain downloads", async t => {
  const home = await tempDir(t);
  const gopls = join(home, "gopls");
  await writeFile(gopls, "", { mode: 0o755 });
  await writeFile(join(home, "go"), "", { mode: 0o755 });
  env(t, { HOME: home, XDG_DATA_HOME: home, PATH: home, PI_LSP_GOPLS: undefined, GOTOOLCHAIN: "auto" });
  const command = await resolveCommand(sourceLanguage("main.go").adapter);
  assert.equal(command.executable, gopls);
  assert.equal(command.env?.GOTOOLCHAIN, "local");
  assert.equal(process.env.GOTOOLCHAIN, "auto");
});

test("installed jdtls launcher receives an isolated workspace and honors explicit Java", async t => {
  const home = await tempDir(t);
  const launcher = join(home, "jdtls");
  const javaPath = join(home, "java");
  await writeFile(launcher, "", { mode: 0o755 });
  await writeFile(javaPath, `#!${process.execPath}\nconsole.error('openjdk version "21.0.13"');\n`, { mode: 0o755 });
  env(t, { HOME: home, XDG_DATA_HOME: home, PATH: home, PI_LSP_JDTLS_HOME: undefined, PI_LSP_JAVA: javaPath });
  const command = await resolveCommand(sourceLanguage("Main.java").adapter);
  t.after(() => command.dispose?.());
  assert.equal(command.executable, launcher);
  assert.deepEqual(command.args.slice(0, 2), ["--java-executable", javaPath]);
  assert.equal(command.args[2], "-configuration");
  assert.equal(command.args[4], "-data");
  assert.doesNotMatch(command.args[5], /^\/.*pi-lsp-adapter-/);
  assert.equal(existsSync(join(home, "pi-lsp")), false);
});

test("Go does not search former caches or Go install directories outside PATH", async t => {
  const home = await tempDir(t);
  const prefix = join(home, "pi-lsp");
  const cachedGo = join(prefix, "runtimes", "go", `1.28.0-${process.platform}-${process.arch}`, "bin");
  const cachedBin = join(prefix, "bin");
  const goPath = join(home, "go");
  const goBin = join(goPath, "bin");
  for (const dir of [cachedGo, cachedBin, goBin]) await mkdir(dir, { recursive: true });
  await writeFile(join(cachedGo, "go"), "", { mode: 0o755 });
  await writeFile(join(cachedBin, "gopls"), "", { mode: 0o755 });
  const gopls = join(goBin, "gopls");
  await writeFile(gopls, "", { mode: 0o755 });
  env(t, { HOME: home, XDG_DATA_HOME: home, PATH: home, PI_LSP_GOPLS: undefined, GOBIN: goBin, GOPATH: goPath });
  const go = sourceLanguage("main.go").adapter;
  await assert.rejects(resolveCommand(go), /go was not found on PATH/);
  process.env.PATH = cachedGo;
  await assert.rejects(resolveCommand(go), /gopls was not found on PATH/);
  process.env.PATH = [cachedGo, goBin].join(delimiter);
  assert.equal((await resolveCommand(go)).executable, gopls);
});
