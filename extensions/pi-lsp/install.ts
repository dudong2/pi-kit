import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { Adapter } from "./adapters.ts";
import { terminateProcessGroup } from "./processes.ts";
import type { ServerCommand } from "./server.ts";

export type ConfirmInstall = (plan: { name: string; package: string; destination: string }, signal?: AbortSignal) => Promise<boolean>;

function absolute(value: string | undefined): string | undefined {
  return value && isAbsolute(value) ? value : undefined;
}

function onPath(executable: string): string[] {
  return (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).map(dir => join(dir, executable));
}

async function firstExecutable(paths: (string | undefined)[]): Promise<string | undefined> {
  for (const path of new Set(paths)) {
    if (!path) continue;
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return path;
    } catch { /* try next candidate */ }
  }
}

// Package data lives outside the repository, independently of npm's global prefix.
function dataDir(): string {
  return join(absolute(process.env.XDG_DATA_HOME) ?? join(homedir(), ".local", "share"), "pi-lsp");
}

function manualCommand(adapter: Adapter): string {
  return adapter.installer === "go"
    ? `go install ${adapter.package} (requires Go on PATH; add its bin directory to PATH if needed)`
    : `npm install -g --prefix ~/.local ${adapter.package}`;
}

async function runInstaller(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(300_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  deadline.throwIfAborted();
  const child = spawn(executable, args, { cwd, env, detached: true, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  let stopping: Promise<void> | undefined;
  const stop = () => { stopping = terminateProcessGroup(child.pid); };
  deadline.addEventListener("abort", stop, { once: true });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-3_000); });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    deadline.throwIfAborted();
    if (code !== 0) throw new Error(stderr.trim() || `Installer exited with status ${code}.`);
  } finally {
    deadline.removeEventListener("abort", stop);
    await stopping;
  }
}

export async function resolveCommand(adapter: Adapter, confirm?: ConfirmInstall, signal?: AbortSignal): Promise<ServerCommand> {
  if (process.platform === "win32") throw new Error("pi-lsp currently supports macOS and Linux.");
  signal?.throwIfAborted();
  const { id, executable, args, installer } = adapter;
  const prefix = dataDir();
  const managed = join(prefix, "bin", executable);
  const override = process.env[adapter.override];
  const go = id === "go" ? await firstExecutable(onPath("go")) : undefined;
  if (id === "go" && !go) throw new Error("gopls requires the Go toolchain. Install Go and make `go` available on PATH, then retry.");
  if (override) {
    const path = await firstExecutable([absolute(override)]);
    if (!path) throw new Error(`${adapter.override} must be the absolute path of an executable ${executable}.`);
    return { executable: path, args };
  }
  const goPaths = id === "go" ? [absolute(process.env.GOBIN),
    ...(process.env.GOPATH ?? "").split(delimiter).filter(isAbsolute).map(dir => join(dir, "bin")),
    join(homedir(), "go", "bin"),
  ].map(dir => dir ? join(dir, executable) : undefined) : [];
  const installed = await firstExecutable([managed, join(homedir(), ".local", "bin", executable), ...onPath(executable), ...goPaths]);
  if (installed) return { executable: installed, args };
  const manual = `Install manually: ${manualCommand(adapter)}.`;
  if (!confirm) throw new Error(`${executable} is not installed. ${manual}`);
  const manager = go ?? await firstExecutable(onPath("npm"));
  if (!manager) throw new Error(`${executable} is not installed and npm was not found on PATH. ${manual}`);
  signal?.throwIfAborted();
  const approved = await confirm({ name: executable, package: adapter.package, destination: prefix }, signal);
  signal?.throwIfAborted();
  if (!approved) throw new Error(`Installation of ${executable} was not approved. ${manual}`);
  // A different Pi process may have installed it while the approval dialog was open.
  if (await firstExecutable([managed])) return { executable: managed, args };
  await mkdir(join(prefix, "bin"), { recursive: true });
  try {
    if (installer === "go") {
      await runInstaller(manager, ["install", adapter.package], prefix, {
        ...process.env, GOBIN: join(prefix, "bin"), GOWORK: "off", GOTOOLCHAIN: "local", GOTELEMETRY: "off",
      }, signal);
    } else {
      await runInstaller(manager, ["install", "--global", "--prefix", prefix, "--registry=https://registry.npmjs.org",
        "--ignore-scripts", "--no-audit", "--no-fund", adapter.package], prefix, process.env, signal);
    }
  } catch (error) {
    signal?.throwIfAborted();
    const requirement = installer === "go" ? " This version of gopls requires Go 1.27 or newer to install." : "";
    throw new Error(`Couldn't install ${executable}.${requirement} ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!await firstExecutable([managed])) throw new Error(`The installer did not create ${managed}. ${manual}`);
  return { executable: managed, args };
}
