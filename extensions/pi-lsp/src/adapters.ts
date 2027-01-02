import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { dirname, extname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

export type ServerSettings = Record<string, unknown>;
type ExecutableAdapter = {
  id: "typescript" | "python" | "go" | "c";
  executable: string;
  args: string[];
  override: string;
  installHint: string;
};
type JavaAdapter = { id: "java" };
export type Adapter = ExecutableAdapter | JavaAdapter;

const shellInstall = (command: string) => `Run this in a terminal:\n  ${command}`;

const typescript: ExecutableAdapter = {
  id: "typescript", executable: "vtsls", args: ["--stdio"], override: "PI_LSP_VTSLS",
  installHint: shellInstall("npm install -g @vtsls/language-server"),
};
const python: ExecutableAdapter = {
  id: "python", executable: "pyright-langserver", args: ["--stdio"], override: "PI_LSP_PYRIGHT",
  installHint: shellInstall("npm install -g pyright"),
};
const go: ExecutableAdapter = {
  id: "go", executable: "gopls", args: ["serve"], override: "PI_LSP_GOPLS",
  installHint: `${shellInstall("go install golang.org/x/tools/gopls@latest")}\nAdd the directory containing gopls to PATH (GOBIN if set, otherwise the bin directory under GOPATH).`,
};
const java: JavaAdapter = { id: "java" };
const c: ExecutableAdapter = {
  id: "c", executable: "clangd", args: [], override: "PI_LSP_CLANGD",
  installHint: "Follow https://clangd.llvm.org/installation for your OS, then add clangd to PATH or set PI_LSP_CLANGD to its absolute executable path.",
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
  ".java": { adapter: java, languageId: "java" },
  ".c": { adapter: c, languageId: "c" },
  ".h": { adapter: c, languageId: "c" },
};

export function sourceLanguage(file: string) {
  const language = extensions[extname(file).toLowerCase()];
  if (!language) throw new Error("pi-lsp supports TypeScript, JavaScript, Python, Go, Java and C source files.");
  return language;
}

async function exists(path: string, mode?: number): Promise<boolean> {
  try { await access(path, mode); return true; } catch { return false; }
}

export async function projectRoot(adapter: Adapter, cwd: string, file: string): Promise<string> {
  if (adapter.id === "typescript") return cwd; // tsserver discovers each file's tsconfig/jsconfig.
  const markers = adapter.id === "c" ? [".clangd", "compile_commands.json", "compile_flags.txt"]
    : ["pyrightconfig.json", "pyproject.toml", "setup.cfg", "setup.py", ".venv"];
  let goModule: string | undefined;
  let javaProject: string | undefined;
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (adapter.id === "go") {
      if (process.env.GOWORK !== "off" && await exists(join(dir, "go.work"))) return dir;
      if (!goModule && await exists(join(dir, "go.mod"))) goModule = dir;
    } else if (adapter.id === "java") {
      for (const marker of ["pom.xml", "settings.gradle", "settings.gradle.kts", "build.gradle", "build.gradle.kts", ".project"]) {
        if (await exists(join(dir, marker))) { javaProject = dir; break; }
      }
    } else {
      for (const marker of markers) {
        if (await exists(join(dir, marker))) return dir;
      }
    }
    if (dir === cwd || dir === dirname(dir)) break;
  }
  return goModule ?? javaProject ?? cwd;
}

export async function serverSettings(adapter: Adapter, root: string): Promise<{
  settings: ServerSettings; initializationOptions?: ServerSettings; referencesReadyLog?: RegExp; jdtls?: boolean;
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
    case "java": return { settings: {}, jdtls: true, initializationOptions: { workspaceFolders: [pathToFileURL(root).href] } };
    case "c": return { settings: {} };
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
