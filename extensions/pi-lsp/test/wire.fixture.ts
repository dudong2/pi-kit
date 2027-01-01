import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  createProtocolConnection, type DefinitionParams, type DidChangeTextDocumentParams,
  type DidCloseTextDocumentParams, type DidOpenTextDocumentParams, type DocumentSymbolParams,
} from "vscode-languageserver-protocol/node.js";

const mode = process.argv[2];
const docs = new Map<string, string>();
const connection = createProtocolConnection(process.stdin, process.stdout);
const log = (event: string, data?: unknown) => appendFileSync("wire.jsonl", `${JSON.stringify({ event, data, pid: process.pid })}\n`);
const start = { line: 0, character: 9 };
const range = { start, end: { line: 0, character: 13 } };

connection.onRequest("initialize", params => {
  log("initialize", params);
  return { capabilities: {
    definitionProvider: true, implementationProvider: true, hoverProvider: true, referencesProvider: true,
    documentSymbolProvider: true, positionEncoding: "utf-16", textDocumentSync: { openClose: true, change: 2 },
  } };
});
connection.onNotification("initialized", async () => {
  const settings = await connection.sendRequest("workspace/configuration", { items: [{}, { section: "typescript.validate" }] });
  log("configuration", settings);
  if (mode === "java-ready") {
    await delay(85);
    log("java-ready");
    await connection.sendNotification("language/status", { type: "ServiceReady" });
  }
});
connection.onNotification("textDocument/didOpen", ({ textDocument }: DidOpenTextDocumentParams) => {
  docs.set(textDocument.uri, textDocument.text);
  log("open", textDocument);
  if (mode === "python-ready") {
    void delay(85).then(() => {
      log("python-ready");
      return connection.sendNotification("window/logMessage", { type: 3, message: "Found 2 source files" });
    });
  }
});
connection.onNotification("textDocument/didChange", (params: DidChangeTextDocumentParams) => {
  docs.set(params.textDocument.uri, params.contentChanges[0].text);
  log("change", params);
});
connection.onNotification("textDocument/didClose", ({ textDocument }: DidCloseTextDocumentParams) => {
  docs.delete(textDocument.uri);
  log("close", textDocument);
});
connection.onRequest("textDocument/documentSymbol", ({ textDocument }: DocumentSymbolParams) => {
  log("symbols", textDocument);
  const names = Array.from(docs.get(textDocument.uri)!.matchAll(/function (\w+)/g), match => match[1]);
  return names.map((name, line) => ({ name, kind: 12, range, selectionRange: {
    start: { line, character: 9 }, end: { line, character: 9 + name.length },
  } }));
});
let definitionCount = 0;
connection.onRequest("textDocument/definition", async (params: DefinitionParams, token) => {
  log("definition", params);
  if (mode === "slow") await delay(150);
  if (mode === "hang-on-shutdown" && ++definitionCount === 1) {
    await new Promise<void>(resolve => { token.onCancellationRequested(resolve); });
  }
  return [{ targetUri: params.textDocument.uri, targetRange: range, targetSelectionRange: range }];
});
connection.onRequest("textDocument/references", (params: DefinitionParams) => {
  log("references", params);
  return [0, 0, 1].map(line => ({ uri: params.textDocument.uri, range: {
    start: { line, character: 0 }, end: { line, character: 4 },
  } }));
});
connection.onRequest("textDocument/hover", (params: DefinitionParams) => {
  log("hover", params);
  return { contents: { kind: "markdown", value: docs.get(params.textDocument.uri) } };
});
connection.onRequest("shutdown", async () => {
  log("shutdown");
  if (mode === "hang-on-shutdown") await delay(60_000);
  return null;
});
connection.onNotification("exit", () => {
  log("exit");
  process.exit(0);
});
connection.listen();
