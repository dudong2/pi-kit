import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";
import { isPresetName, loadPresets, resolvePreset, type Preset } from "./presets.ts";

const USAGE = "Usage: /delegate [--preset <name>] <request>";
const PRESET_FLAG = /^--preset(?=\s|$)/;
const PRESET_PREFIX = /^\s*--preset(?:[ \t]+([A-Za-z0-9_-]*))?$/;
const CURRENT = { name: "current", config: undefined };
type Choice = { name: string; config: Preset | undefined };
type Request = { prompt: string; choice: Choice };

function parseCommand(args: string): { request: string; name: string } {
  const request = args.trim();
  if (PRESET_FLAG.test(request)) {
    const match = /^--preset\s+(\S+)\s+(\S[\s\S]*)$/.exec(request);
    if (!match || !isPresetName(match[1]) || PRESET_FLAG.test(match[2])) throw new Error(USAGE);
    return { request, name: match[1] };
  }
  if (!request || request.startsWith("--")) throw new Error(USAGE);
  return { request, name: "current" };
}

function presetDescription(preset: Preset) {
  const fallback = "command" in preset ? basename(preset.command)
    : `Pi · ${preset.model ?? "current model"} · ${preset.thinking ?? "current thinking level"}`;
  const compact = (text: string) => stripVTControlCharacters(text).replace(/\s+/g, " ").trim();
  return compact(preset.description ?? "") || compact(fallback);
}

function completePreset(prefix: string): AutocompleteItem[] | null {
  const match = PRESET_PREFIX.exec(prefix);
  if (!match) return null;
  const typed = match[1] ?? "";
  const suggestions: AutocompleteItem[] = [];
  if (CURRENT.name.startsWith(typed)) {
    suggestions.push({ label: CURRENT.name, value: "--preset current ", description: "Current Pi model and thinking level" });
  }
  try {
    const presets = loadPresets();
    for (const name of [...presets.keys()].sort()) {
      if (name.startsWith(typed)) {
        suggestions.push({ label: name, value: `--preset ${name} `, description: presetDescription(presets.get(name)!) });
      }
    }
  } catch {
    // The default still works. Submitting a named preset reports the configuration error.
  }
  return suggestions.length ? suggestions : null;
}

function withPresetTabCompletion(current: AutocompleteProvider): AutocompleteProvider {
  const completingPreset = (lines: string[], line: number, col: number) => {
    const args = /^\/delegate(?::\d+)? (.*)$/.exec((lines[line] ?? "").slice(0, col).trimStart())?.[1];
    return args !== undefined && PRESET_PREFIX.test(args);
  };
  return {
    triggerCharacters: current.triggerCharacters,
    // Pi 1.12 routes Tab after a slash command as forced file completion. Keep other editor contexts unchanged.
    shouldTriggerFileCompletion: (lines, line, col) => completingPreset(lines, line, col) ||
      (current.shouldTriggerFileCompletion?.(lines, line, col) ?? true),
    getSuggestions: (lines, line, col, options) => current.getSuggestions(lines, line, col,
      options.force && completingPreset(lines, line, col) ? { ...options, force: false } : options),
    applyCompletion: current.applyCompletion.bind(current),
  };
}

export function registerDelegateCommand(pi: ExtensionAPI) {
  let pending: Request | undefined;
  let submitted: Request | undefined;
  let active: { choice: Choice; dispatched: boolean } | undefined;
  const reset = () => { pending = submitted = active = undefined; };

  pi.registerCommand("delegate", {
    description: "Delegate a request using current Pi or an explicit --preset",
    getArgumentCompletions: completePreset,
    async handler(args, ctx) {
      if (!ctx.isIdle()) {
        ctx.ui.notify("Wait for the current turn to finish before using /delegate.", "warning");
        return;
      }
      if (!pi.getActiveTools().includes("delegate")) {
        ctx.ui.notify("Enable the delegate tool before using /delegate.", "warning");
        return;
      }
      let parsed: ReturnType<typeof parseCommand>;
      let config: Preset | undefined;
      try {
        parsed = parseCommand(args);
        config = resolvePreset(parsed.name);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
        return;
      }
      pending = { prompt: `/delegate ${parsed.request}`, choice: { name: parsed.name, config } };
      pi.sendUserMessage(pending.prompt, { expandPromptTemplates: false });
    },
  });

  pi.on("input", (event) => {
    // Only the message sent by the command handler can carry its choice into a run.
    submitted = event.source === "extension" && !event.streamingBehavior && event.text === pending?.prompt ? pending : undefined;
    pending = undefined;
  });
  pi.on("before_agent_start", (event) => {
    const request = event.messageType === "user" && event.prompt === submitted?.prompt ? submitted : undefined;
    reset();
    if (!request) return;
    active = { choice: request.choice, dispatched: false };
    event.systemPromptOptions.promptGuidelines.push(
      `The user explicitly requested /delegate for this turn. Use the delegate tool for the requested work; ` +
      `the tool will apply the user's selected preset (${request.choice.name}) to every worker, so omit preset arguments. ` +
      "Use one self-contained task or split into independent tasks with non-overlapping write scopes. " +
      "Sequential prerequisites and integration are allowed. If prerequisites prevent delegation, report the blocker instead of silently doing the whole request yourself.",
    );
  });
  pi.on("agent_settled", (event, ctx) => {
    if (active && !active.dispatched && !event.aborted) ctx.ui.notify("No delegate workers were started.", "info");
    reset();
  });
  pi.on("session_start", (_event, ctx) => {
    reset();
    if (ctx.hasUI) ctx.ui.addAutocompleteProvider(withPresetTabCompletion);
  });

  return {
    selection: (): Choice => active?.choice ?? CURRENT,
    markDispatched: () => { if (active) active.dispatched = true; },
  };
}
