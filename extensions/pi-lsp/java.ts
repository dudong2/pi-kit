import { execFile } from "node:child_process";
import { cp, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { absolute, firstExecutable, onPath } from "./processes.ts";
import type { ServerCommand } from "./server.ts";

type JdtlsArchive = { kind: "archive"; home: string; config: string; jar: string };
type Jdtls = JdtlsArchive | { kind: "launcher"; executable: string };
const jdkHint = "Download and install the JDK version required by your Eclipse JDT LS release from https://adoptium.net/temurin/releases/. Set JAVA_HOME to the installed JDK or add its bin directory to PATH, then start Pi again.";

function configName(): string {
  if ((process.platform !== "darwin" && process.platform !== "linux") || (process.arch !== "x64" && process.arch !== "arm64")) {
    throw new Error("Launching an Eclipse JDT LS archive requires macOS or Linux on x64 or arm64.");
  }
  return `config_${process.platform === "darwin" ? "mac" : "linux"}${process.arch === "arm64" ? "_arm" : ""}`;
}

async function inspect(home: string): Promise<JdtlsArchive | undefined> {
  const config = join(home, configName());
  try {
    if (!(await stat(join(config, "config.ini"))).isFile()) return;
    const plugins = join(home, "plugins");
    for (const name of await readdir(plugins)) {
      if (/^org\.eclipse\.equinox\.launcher_[\w.-]+\.jar$/.test(name)) {
        const jar = join(plugins, name);
        if ((await stat(jar)).isFile()) return { kind: "archive", home, config, jar };
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function findJdtls(): Promise<Jdtls | undefined> {
  const custom = process.env.PI_LSP_JDTLS_HOME;
  if (custom) {
    const home = absolute(custom);
    const server = home && await inspect(home);
    if (!server) throw new Error("PI_LSP_JDTLS_HOME must point to the absolute directory of an extracted Eclipse JDT LS distribution.");
    return server;
  }
  const executable = await firstExecutable(onPath("jdtls"));
  if (executable) return { kind: "launcher", executable };
}

const exec = promisify(execFile);
async function isCompatibleJava(executable: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  try {
    const { stdout, stderr } = await exec(executable, ["-version"], { timeout: 5_000, signal, maxBuffer: 64 * 1024 });
    return Number(/\bversion "(\d+)/.exec(`${stdout}\n${stderr}`)?.[1] ?? 0) >= 21;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

export async function findJava(signal?: AbortSignal): Promise<string | undefined> {
  const custom = process.env.PI_LSP_JAVA;
  if (custom) {
    const java = await firstExecutable([absolute(custom)]);
    if (!java || !await isCompatibleJava(java, signal)) throw new Error("PI_LSP_JAVA must be the absolute path of an executable Java 21 or newer.");
    return java;
  }
  const javaHome = absolute(process.env.JAVA_HOME);
  // Do not launch the macOS system stub, which can try to prompt to install Java.
  const pathCandidates = onPath("java").filter(candidate => process.platform !== "darwin" || candidate !== "/usr/bin/java");
  for (const candidate of new Set([javaHome && join(javaHome, "bin", "java"), ...pathCandidates])) {
    if (candidate && await firstExecutable([candidate]) && await isCompatibleJava(candidate, signal)) return candidate;
  }
}

export async function javaCommand(jdtls: Jdtls, java: string | undefined, signal?: AbortSignal): Promise<ServerCommand> {
  signal?.throwIfAborted();
  const executable = jdtls.kind === "launcher" ? jdtls.executable : java;
  if (!executable) throw new Error(`Java was not found. ${jdkHint}`);
  // A private configuration and data directory prevents Eclipse workspace locks across Pi sessions.
  const state = await mkdtemp(join(tmpdir(), "pi-lsp-jdtls-"));
  const dispose = () => rm(state, { recursive: true, force: true });
  const config = join(state, "config");
  try {
    const env = { ...process.env };
    delete env.CLIENT_HOST;
    delete env.CLIENT_PORT;
    const workspaceArgs = ["-configuration", config, "-data", join(state, "workspace")];
    if (jdtls.kind === "launcher") {
      const override = java ? ["--java-executable", java] : [];
      return { executable, args: [...override, ...workspaceArgs], env, dispose };
    }
    await cp(jdtls.config, config, { recursive: true });
    signal?.throwIfAborted();
    return {
      executable, env, dispose,
      args: ["-Declipse.application=org.eclipse.jdt.ls.core.id1", "-Dosgi.bundles.defaultStartLevel=4",
        "-Declipse.product=org.eclipse.jdt.ls.core.product", `-Dosgi.install.area=${pathToFileURL(jdtls.home + sep).href}`,
        "-Xmx1G", "--add-modules=ALL-SYSTEM", "--add-opens", "java.base/java.util=ALL-UNNAMED",
        "--add-opens", "java.base/java.lang=ALL-UNNAMED", "-jar", jdtls.jar, ...workspaceArgs],
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
