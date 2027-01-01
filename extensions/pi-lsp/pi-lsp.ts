import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { NavigationService } from "./service.ts";

const parameters = Type.Object({
  action: Type.Union([
    Type.Literal("definition"), Type.Literal("references"), Type.Literal("hover"),
    Type.Literal("implementation"), Type.Literal("document_symbols"),
  ]),
  file: Type.String({ minLength: 1, description: "TypeScript, JavaScript, Python, Go, Java or C source file (including C headers) relative to the Pi working directory." }),
  line: Type.Optional(Type.Integer({ minimum: 1, description: "1-based line; omit when using symbol." })),
  character: Type.Optional(Type.Integer({ minimum: 1, description: "1-based UTF-16 column; omit when using symbol." })),
  symbol: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: "Exact name or qualified name of a declaration in file, e.g. AuthService.login." })),
  refresh: Type.Optional(Type.Boolean({ description: "Restart the language server before querying; useful after a project-wide change." })),
});

export default function piLsp(pi: ExtensionAPI): void {
  let service: Promise<NavigationService> | undefined;
  const lifetime = new AbortController();

  pi.registerTool({
    name: "lsp",
    label: "LSP navigation",
    description: "Read-only definitions, references, hover, implementations, and document symbols for TypeScript, JavaScript, Python, Go, Java, and C. Uses existing tools only. If a server or runtime is missing, show the user how to install it; do not run installation commands on their behalf.",
    promptSnippet: "Navigate a TS/JS, Python, Go, Java, or C symbol by file + symbol or file + 1-based position.",
    parameters,
    async execute(_toolCallId, args, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      lifetime.signal.throwIfAborted();
      if (!ctx.isProjectTrusted()) throw new Error("pi-lsp only starts language servers in trusted projects.");
      service ??= import("./service.ts").then(({ NavigationService }) => new NavigationService());
      const text = await (await service).query(ctx.cwd, args, signal);
      return { content: [{ type: "text", text }], details: null };
    },
  });

  pi.on("session_shutdown", async () => {
    lifetime.abort(new Error("The pi-lsp session has ended."));
    if (service) await (await service).dispose();
  });
}
