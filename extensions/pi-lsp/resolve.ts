import type { Adapter } from "./adapters.ts";
import { findJava, findJdtls, javaCommand } from "./java.ts";
import { absolute, firstExecutable, onPath } from "./processes.ts";
import type { ServerCommand } from "./server.ts";

async function findExecutableServer(adapter: Exclude<Adapter, { id: "java" }>): Promise<string | undefined> {
  const { executable } = adapter;
  const override = process.env[adapter.override];
  if (override) {
    const path = await firstExecutable([absolute(override)]);
    if (!path) throw new Error(`${adapter.override} must be the absolute path of an executable ${executable}.`);
    return path;
  }
  return firstExecutable(onPath(executable));
}

export async function resolveCommand(adapter: Adapter, signal?: AbortSignal): Promise<ServerCommand> {
  if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("pi-lsp currently supports macOS and Linux.");
  signal?.throwIfAborted();
  if (adapter.id === "java") {
    const jdtls = await findJdtls();
    if (!jdtls) throw new Error([
      "Eclipse JDT LS was not found on PATH. If already installed, add jdtls to PATH or set PI_LSP_JDTLS_HOME.",
      "Choose a release at https://download.eclipse.org/jdtls/milestones/?d and extract its .tar.gz into its own directory.",
      "In a terminal, replace the example path with the extracted directory containing plugins/ and config_* and start Pi:",
      "  PI_LSP_JDTLS_HOME=/absolute/path/to/jdtls pi",
      "Use the JDK version required by the JDT LS release.",
    ].join("\n"));
    // A launcher on PATH can find its own JDK unless the user explicitly overrides it.
    const java = jdtls.kind === "archive" || process.env.PI_LSP_JAVA ? await findJava(signal) : undefined;
    return javaCommand(jdtls, java, signal);
  }
  const executable = await findExecutableServer(adapter);
  if (adapter.id === "go" && !await firstExecutable(onPath("go"))) {
    const prerequisite = "go was not found on PATH. Follow https://go.dev/doc/install if Go is not installed, then add go to PATH.";
    throw new Error(executable ? prerequisite : `${prerequisite}\n${adapter.installHint}`);
  }
  if (!executable) throw new Error(`${adapter.executable} was not found on PATH. ${adapter.installHint}`);
  return { executable, args: adapter.args, ...(adapter.id === "go" && { env: { ...process.env, GOTOOLCHAIN: "local" } }) };
}
