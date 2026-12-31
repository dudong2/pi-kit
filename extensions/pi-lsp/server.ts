import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  CancellationTokenSource, createProtocolConnection, StreamMessageReader, StreamMessageWriter,
  type ConfigurationParams, type InitializeParams, type InitializeResult,
} from "vscode-languageserver-protocol/node.js";
import type { ServerSettings } from "./adapters.ts";
import { terminateProcessGroup } from "./processes.ts";

export type ServerCommand = { executable: string; args: string[] };
export type ServerOptions = { settings: ServerSettings; initializationOptions?: ServerSettings; referencesReadyLog?: RegExp };

function configuration(settings: ServerSettings, section = ""): unknown {
  let value: unknown = settings;
  for (const key of section ? section.split(".") : []) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return null;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export class RequestTimeout extends Error {}

export class LspServer {
  readonly root: string;
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #connection: ReturnType<typeof createProtocolConnection>;
  readonly #closed: Promise<void>;
  readonly #options: ServerOptions;
  readonly #referencesReady?: Promise<true>;
  #referenceIndexReported = false;
  #referenceWaitExpired = false;
  #alive = true;
  #stopping?: Promise<void>;

  constructor(root: string, command: ServerCommand, options: ServerOptions) {
    this.root = root;
    this.#options = options;
    // Own the process group so a hung wrapper cannot leave tsserver behind.
    this.#child = spawn(command.executable, command.args, { cwd: root, detached: true, stdio: "pipe" });
    const connection = this.#connection = createProtocolConnection(
      new StreamMessageReader(this.#child.stdout), new StreamMessageWriter(this.#child.stdin),
    );
    this.#closed = new Promise(resolve => this.#child.once("close", resolve));
    const disconnected = () => {
      this.#alive = false;
      connection.dispose();
    };
    this.#child.once("error", disconnected);
    this.#child.once("exit", disconnected);
    this.#child.stderr.resume();
    connection.onClose(disconnected);
    connection.onError(disconnected);
    connection.onRequest("workspace/configuration", (params: ConfigurationParams) =>
      params.items.map(item => configuration(this.#options.settings, item.section)));
    connection.onNotification("textDocument/publishDiagnostics", () => {});
    connection.onRequest("workspace/diagnostic/refresh", () => null);
    const marker = options.referencesReadyLog;
    if (marker) {
      this.#referencesReady = new Promise(resolve => {
        const subscription = connection.onNotification("window/logMessage", ({ message }: { message: string }) => {
          if (marker.test(message.trim())) {
            this.#referenceIndexReported = true;
            subscription.dispose();
            resolve(true);
          }
        });
      });
    }
    connection.listen();
  }

  get alive(): boolean { return this.#alive; }

  async initialize(): Promise<InitializeResult["capabilities"]> {
    const rootUri = pathToFileURL(this.root).href;
    const params: InitializeParams = {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: basename(this.root) }],
      clientInfo: { name: "pi-lsp" },
      initializationOptions: this.#options.initializationOptions,
      capabilities: {
        general: { positionEncodings: ["utf-16"] },
        workspace: { configuration: true },
        textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: true } },
      },
    };
    const { capabilities } = await this.request<InitializeResult>("initialize", params, undefined, 15_000);
    if (capabilities.positionEncoding && capabilities.positionEncoding !== "utf-16") {
      throw new Error(`Unsupported LSP position encoding: ${capabilities.positionEncoding}.`);
    }
    await this.notify("initialized", {});
    return capabilities;
  }

  async waitForReferences(signal: AbortSignal): Promise<boolean> {
    if (!this.#referencesReady || this.#referenceIndexReported) return true;
    if (this.#referenceWaitExpired) return false;
    const timer = new AbortController();
    try {
      const ready = await Promise.race([this.#referencesReady, delay(2_500, false, {
        ref: false, signal: AbortSignal.any([signal, timer.signal]),
      })]);
      this.#referenceWaitExpired = !ready;
      return ready;
    } finally { timer.abort(); }
  }

  async request<T>(method: string, params: object | null, signal?: AbortSignal, timeoutMs = 12_000): Promise<T> {
    if (!this.alive) throw new Error("The language server disconnected.");
    signal?.throwIfAborted();
    const source = new CancellationTokenSource();
    const timeout = AbortSignal.timeout(timeoutMs);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let onAbort: () => void = () => {};
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        reject(signal?.aborted ? signal.reason : new RequestTimeout(`LSP request timed out: ${method}.`));
        source.cancel();
      };
      deadline.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([this.#connection.sendRequest<T>(method, params, source.token), aborted]);
    } finally {
      deadline.removeEventListener("abort", onAbort);
      source.dispose();
    }
  }

  notify(method: string, params?: object): Promise<void> {
    return params ? this.#connection.sendNotification(method, params) : this.#connection.sendNotification(method);
  }

  stop(): Promise<void> {
    return this.#stopping ??= this.#stop();
  }

  async #stop(): Promise<void> {
    if (this.alive) {
      try {
        await this.request("shutdown", null, undefined, 500);
        await this.notify("exit");
        await Promise.race([this.#closed, delay(250, undefined, { ref: false })]);
      } catch { /* fall back to terminating the owned group */ }
    }
    this.#alive = false;
    this.#connection.dispose();
    await terminateProcessGroup(this.#child.pid);
    await Promise.race([this.#closed, delay(250, undefined, { ref: false })]);
  }
}
