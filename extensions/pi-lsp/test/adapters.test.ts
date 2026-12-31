import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { projectRoot, serverSettings, sourceLanguage } from "../adapters.ts";
import { resolveCommand } from "../install.ts";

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

test("a missing server never invokes the package manager without approval; approved install is reused", async t => {
  const home = await tempDir(t);
  const bin = join(home, "path");
  await mkdir(bin);
  const data = join(home, "data");
  const prefix = join(data, "pi-lsp");
  env(t, { HOME: home, XDG_DATA_HOME: data, PATH: bin, PI_LSP_PYRIGHT: undefined });
  // Unit fixture for the process/arguments boundary, not a real package-manager installation.
  await writeFile(join(bin, "npm"), `#!${process.execPath}\n${[
    'const { writeFileSync } = require("node:fs");',
    'const { join } = require("node:path");',
    'const args = process.argv.slice(2);',
    'writeFileSync("args.json", JSON.stringify(args));',
    'writeFileSync(join(process.cwd(), "bin", "pyright-langserver"), "", { mode: 0o755 });',
  ].join("\n")}\n`, { mode: 0o755 });
  const { adapter } = sourceLanguage("main.py");
  await assert.rejects(resolveCommand(adapter), /Install manually/);
  await assert.rejects(resolveCommand(adapter, async () => false), /not approved/);
  assert.equal(existsSync(prefix), false);
  const expected = { executable: join(prefix, "bin", "pyright-langserver"), args: ["--stdio"] };
  const command = await resolveCommand(adapter, async plan => {
    assert.deepEqual(plan, { name: "pyright-langserver", package: "pyright@1.1.414", destination: prefix });
    assert.equal(existsSync(prefix), false);
    return true;
  });
  assert.deepEqual(command, expected);
  const args = JSON.parse(await readFile(join(prefix, "args.json"), "utf8"));
  assert.deepEqual(args, ["install", "--global", "--prefix", prefix, "--registry=https://registry.npmjs.org",
    "--ignore-scripts", "--no-audit", "--no-fund", "pyright@1.1.414"]);
  assert.deepEqual(await resolveCommand(adapter), expected);
});

test("missing Go toolchain is an actionable prerequisite, not a request to install Go", async t => {
  const home = await tempDir(t);
  env(t, { HOME: home, XDG_DATA_HOME: home, PATH: home, PI_LSP_GOPLS: undefined });
  await assert.rejects(resolveCommand(sourceLanguage("main.go").adapter, async () => {
    assert.fail("no install dialog should be shown without the Go toolchain");
  }), /make `go` available on PATH/);
});
