import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { dirname, extname, isAbsolute, join } from "node:path";

export type AdapterId = "typescript" | "python" | "go";
export type ServerSettings = Record<string, unknown>;
export type Adapter = {
  id: AdapterId;
  executable: string;
  args: string[];
  override: string;
  installer: "npm" | "go";
  package: string;
};

const typescript: Adapter = {
  id: "typescript", executable: "vtsls", args: ["--stdio"], override: "PI_LSP_VTSLS",
  installer: "npm", package: "@vtsls/language-server@0.3.0",
};
const python: Adapter = {
  id: "python", executable: "pyright-langserver", args: ["--stdio"], override: "PI_LSP_PYRIGHT",
  installer: "npm", package: "pyright@1.1.414",
};
const go: Adapter = {
  id: "go", executable: "gopls", args: ["serve"], override: "PI_LSP_GOPLS",
  installer: "go", package: "golang.org/x/tools/gopls@v0.25.0",
};

const extensions: Record<string, { adapter: Adapter; languageId: string }> = {
  ".ts": { adapter: typescript, languageId: "typescript" },
  ".mts": { adapter: typescript, languageId: "typescript" },
  ".cts": { adapter: typescript, languageId: "typescript" },
  ".tsx": { adapter: typescript, languageId: "typescriptreact" },
  ".js": { adapter: typescript, languageId: "javascript" },
  ".mjs": { adapter: typescript, languageId: "javascript" },
  ".cjs": { adapter: typescript, languageId: "javascript" },
  ".jsx": { adapter: typescript, languageId: "javascriptreact" },
  ".py": { adapter: python, languageId: "python" },
  ".pyi": { adapter: python, languageId: "python" },
  ".pyw": { adapter: python, languageId: "python" },
  ".go": { adapter: go, languageId: "go" },
};

export function sourceLanguage(file: string) {
  const language = extensions[extname(file).toLowerCase()];
  if (!language) throw new Error("pi-lsp supports TypeScript, JavaScript, Python and Go source files.");
  return language;
}

async function exists(path: string, mode?: number): Promise<boolean> {
  try { await access(path, mode); return true; } catch { return false; }
}

export async function projectRoot(adapter: Adapter, cwd: string, file: string): Promise<string> {
  if (adapter.id === "typescript") return cwd; // tsserver discovers each file's tsconfig/jsconfig.
  let goModule: string | undefined;
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (adapter.id === "go") {
      if (process.env.GOWORK !== "off" && await exists(join(dir, "go.work"))) return dir;
      if (!goModule && await exists(join(dir, "go.mod"))) goModule = dir;
    } else {
      for (const marker of ["pyrightconfig.json", "pyproject.toml", "setup.cfg", "setup.py", ".venv"]) {
        if (await exists(join(dir, marker))) return dir;
      }
    }
    if (dir === cwd || dir === dirname(dir)) break;
  }
  return goModule ?? cwd;
}

export async function serverSettings(adapter: Adapter, root: string): Promise<{
  settings: ServerSettings; initializationOptions?: ServerSettings; referencesReadyLog?: RegExp;
}> {
  switch (adapter.id) {
    case "typescript": return { settings: {
      typescript: {
        validate: { enable: false }, disableAutomaticTypeAcquisition: true,
        tsserver: { useSyntaxServer: "never", experimental: { enableProjectDiagnostics: false } },
      },
      javascript: { validate: { enable: false } },
      vtsls: { autoUseWorkspaceTsdk: false },
    }, initializationOptions: { hostInfo: "pi-lsp" } };
    case "go": {
      const settings = { diagnosticsTrigger: "Save", staticcheck: false };
      return { settings: { gopls: settings }, initializationOptions: settings };
    }
    case "python": {
      const explicit = process.env.PI_LSP_PYTHON;
      if (explicit && (!isAbsolute(explicit) || !await exists(explicit, constants.X_OK))) {
        throw new Error("PI_LSP_PYTHON must be the absolute path of an executable Python interpreter.");
      }
      const venv = process.env.VIRTUAL_ENV;
      const candidates = [join(root, ".venv", "bin", "python"), ...(venv && isAbsolute(venv) ? [join(venv, "bin", "python")] : [])];
      let pythonPath = explicit;
      for (const path of candidates) {
        if (pythonPath) break;
        if (await exists(path, constants.X_OK)) pythonPath = path;
      }
      return {
        settings: { python: {
          ...(pythonPath ? { pythonPath } : {}),
          analysis: { diagnosticMode: "openFilesOnly", typeCheckingMode: "off" },
        } },
        // Pyright enumerates source files after initialization and has no LSP readiness capability.
        referencesReadyLog: /^(?:Found \d+ source files?|No source files found)\.?$/,
      };
    }
  }
}
