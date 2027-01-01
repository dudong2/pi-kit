import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  DocumentSymbol, Hover, InitializeResult, Location, LocationLink, Position, SymbolInformation,
} from "vscode-languageserver-protocol";
import { projectRoot, serverSettings, sourceLanguage, type Adapter } from "./adapters.ts";
import { resolveCommand } from "./resolve.ts";
import { isInside, readSymbols, renderHover, renderLocations, renderSymbols, selectPosition } from "./navigation.ts";
import { LspServer, RequestTimeout } from "./server.ts";

export type Query = {
  action: "definition" | "references" | "hover" | "implementation" | "document_symbols";
  file: string;
  line?: number;
  character?: number;
  symbol?: string;
  refresh?: boolean;
};

type Capabilities = InitializeResult["capabilities"];
type Snapshot = { digest: string; end: Position };
type OpenDocument = Snapshot & { version: number };
type Client = { server: LspServer; capabilities: Capabilities; documents: Map<string, OpenDocument>; idle?: NodeJS.Timeout };
const MAX_FILE = 1024 * 1024;
const MAX_DOCUMENTS = 8;
const MAX_SERVERS = 3;
const DEFAULT_IDLE_MS = 90_000;
const positionMethods = {
  definition: ["textDocument/definition", "definitionProvider"],
  references: ["textDocument/references", "referencesProvider"],
  hover: ["textDocument/hover", "hoverProvider"],
  implementation: ["textDocument/implementation", "implementationProvider"],
} as const;

function idleFromEnv(): number {
  const value = Number(process.env.PI_LSP_IDLE_MS);
  return Number.isSafeInteger(value) && value >= 1_000 && value <= 1_800_000 ? value : DEFAULT_IDLE_MS;
}

async function readSource(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE) throw new Error("pi-lsp requires a regular source file no larger than 1 MiB.");
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const { bytesRead } = await handle.read(buffer, count, buffer.length - count, null);
      if (!bytesRead) break;
      count += bytesRead;
    }
    if (count !== stat.size) throw new Error("File size changed while reading. Retry after the edit completes.");
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, count));
      if (text.includes("\0")) throw new Error("NUL in source file");
      return text;
    } catch { throw new Error("pi-lsp requires a UTF-8 source file."); }
  } finally { await handle.close(); }
}

function validateQuery(query: Query, lines: string[]): Position | undefined {
  const hasCoordinates = query.line !== undefined || query.character !== undefined;
  if (query.action === "document_symbols") {
    if (hasCoordinates || query.symbol !== undefined) throw new Error("document_symbols takes a file, not a symbol or position.");
    return;
  }
  if (query.symbol?.trim() && !hasCoordinates) return;
  if (query.symbol !== undefined || query.line === undefined || query.character === undefined ||
      !Number.isInteger(query.line) || !Number.isInteger(query.character)) {
    throw new Error("Pass either a symbol or both line and character (1-based UTF-16).");
  }
  const line = query.line - 1;
  const character = query.character - 1;
  const text = lines[line];
  if (text === undefined || character < 0 || character > text.length ||
      (character > 0 && /[\uDC00-\uDFFF]/.test(text[character]) && /[\uD800-\uDBFF]/.test(text[character - 1]))) {
    throw new Error("The position is outside the file or splits a UTF-16 surrogate pair.");
  }
  return { line, character };
}

export class NavigationService {
  readonly #command: typeof resolveCommand;
  readonly #idleMs: number;
  readonly #clients = new Map<string, Client>();
  readonly #retiring = new Map<string, Promise<void>>();
  readonly #shutdown = new AbortController();
  #tail = Promise.resolve();

  constructor(options: { command?: typeof resolveCommand; idleMs?: number } = {}) {
    this.#command = options.command ?? resolveCommand;
    this.#idleMs = options.idleMs ?? idleFromEnv();
  }

  query(cwd: string, query: Query, signal?: AbortSignal): Promise<string> {
    const lifetime = signal ? AbortSignal.any([this.#shutdown.signal, signal]) : this.#shutdown.signal;
    // Serialize requests; snapshots and positions cannot race a sync.
    const task = this.#tail.then(() => this.#navigate(cwd, query, lifetime));
    this.#tail = task.then(() => {}, () => {});
    return task;
  }

  async dispose(): Promise<void> {
    this.#shutdown.abort(new Error("The pi-lsp session has ended."));
    const closing = [...this.#clients.keys()].map(key => this.#retire(key));
    await Promise.all([...closing, ...this.#retiring.values(), this.#tail]);
  }

  #retire(key: string): Promise<void> | undefined {
    const client = this.#clients.get(key);
    if (!client) return this.#retiring.get(key);
    clearTimeout(client.idle);
    this.#clients.delete(key);
    const stop = client.server.stop().finally(() => this.#retiring.delete(key));
    this.#retiring.set(key, stop);
    return stop;
  }

  async #getClient(key: string, adapter: Adapter, root: string, refresh: boolean, signal: AbortSignal): Promise<Client> {
    signal.throwIfAborted();
    const current = this.#clients.get(key);
    if (!refresh && current?.server.alive) {
      clearTimeout(current.idle);
      this.#clients.delete(key);
      this.#clients.set(key, current);
      return current;
    }
    await this.#retire(key);
    signal.throwIfAborted();
    const options = await serverSettings(adapter, root);
    const command = await this.#command(adapter, signal);
    let server: LspServer;
    try {
      // Wait for any older shutdowns before spawning, so the process cap holds even during eviction.
      await Promise.all(this.#retiring.values());
      if (this.#clients.size >= MAX_SERVERS) await this.#retire(this.#clients.keys().next().value!);
      signal.throwIfAborted();
      server = new LspServer(root, command, options);
    } catch (error) {
      await command.dispose?.();
      throw error;
    }
    const client: Client = { server, capabilities: {}, documents: new Map() };
    this.#clients.set(key, client);
    try {
      client.capabilities = await server.initialize();
      this.#shutdown.signal.throwIfAborted();
      return client;
    } catch (error) {
      await this.#retire(key);
      if (adapter.id === "java" && !signal.aborted) {
        throw new Error(`Eclipse JDT LS could not start: ${error instanceof Error ? error.message : String(error)} Check the jdtls launcher and the JDK required by your installed JDT LS.`, { cause: error });
      }
      throw error;
    }
  }

  async #sync(client: Client, uri: string, languageId: string, text: string, lines: string[]): Promise<void> {
    const { documents, server } = client;
    const current = documents.get(uri);
    const digest = createHash("sha256").update(text).digest("base64");
    const end = { line: lines.length - 1, character: lines[lines.length - 1].length };
    if (current) {
      documents.delete(uri);
      documents.set(uri, current);
      if (current.digest === digest) return;
      const sync = client.capabilities.textDocumentSync;
      const mode = typeof sync === "number" ? sync : sync?.change;
      if (mode !== 1 && mode !== 2) throw new Error("The server does not support document changes. Retry with refresh: true.");
      const change = mode === 2 ? { range: { start: { line: 0, character: 0 }, end: current.end }, text } : { text };
      const version = current.version + 1;
      await server.notify("textDocument/didChange", { textDocument: { uri, version }, contentChanges: [change] });
      documents.set(uri, { digest, end, version });
    } else {
      if (documents.size === MAX_DOCUMENTS) {
        const oldest = documents.keys().next().value!;
        await server.notify("textDocument/didClose", { textDocument: { uri: oldest } });
        documents.delete(oldest);
      }
      await server.notify("textDocument/didOpen", { textDocument: { uri, languageId, version: 1, text } });
      documents.set(uri, { digest, end, version: 1 });
    }
  }

  async #navigate(cwd: string, query: Query, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const root = await realpath(cwd);
    const requested = resolve(cwd, query.file);
    if (!isInside(resolve(cwd), requested) && !isInside(root, requested)) {
      throw new Error("Pass a source file inside the Pi working directory.");
    }
    const file = await realpath(requested);
    if (!isInside(root, file)) throw new Error("The source file resolves outside the Pi working directory.");
    const { adapter, languageId } = sourceLanguage(file);
    const text = await readSource(file);
    const lines = text.split(/\r\n|\r|\n/);
    let position = validateQuery(query, lines);
    const serverRoot = await projectRoot(adapter, root, file);
    const key = `${adapter.id}:${serverRoot}`;
    const { action } = query;
    const client = await this.#getClient(key, adapter, serverRoot, !!query.refresh, signal);
    const { capabilities, server } = client;
    const uri = pathToFileURL(file).href;
    const textDocument = { uri };
    try {
      signal.throwIfAborted();
      if ((action === "document_symbols" || !position) && !capabilities.documentSymbolProvider) {
        throw new Error("The language server does not support document symbols.");
      }
      if (action !== "document_symbols" && !capabilities[positionMethods[action][1]]) {
        throw new Error(`The language server does not support ${action}.`);
      }
      await server.waitForProject(signal);
      await this.#sync(client, uri, languageId, text, lines);
      if (action === "document_symbols" || !position) {
        const result = await server.request<(DocumentSymbol | SymbolInformation)[] | null>("textDocument/documentSymbol", { textDocument }, signal);
        const symbols = readSymbols(result, uri);
        if (action === "document_symbols") return renderSymbols(root, symbols);
        position = selectPosition(root, uri, symbols, query.symbol!.trim());
      }
      const params = { textDocument, position };
      if (action === "hover") return renderHover(await server.request<Hover | null>("textDocument/hover", params, signal));
      const ready = action !== "references" || await server.waitForReferences(signal);
      const result = await server.request<Location | LocationLink | (Location | LocationLink)[] | null>(
        positionMethods[action][0], action === "references" ? { ...params, context: { includeDeclaration: false } } : params, signal,
      );
      return renderLocations(root, result, ready ? undefined : "Workspace readiness was not confirmed; references may be incomplete.");
    } catch (error) {
      if (error instanceof RequestTimeout || !server.alive) await this.#retire(key);
      throw error;
    } finally {
      if (this.#clients.get(key) === client && !this.#shutdown.signal.aborted) {
        client.idle = setTimeout(() => { void this.#retire(key); }, this.#idleMs).unref();
      }
    }
  }
}
