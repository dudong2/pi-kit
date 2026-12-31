import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Text, TruncatedText } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { approvedPresets, normalizeTasks, Parameters, resolvePresets, type Preset, type Task } from "./presets.ts";
import { configurePiWorker, piInvocation, PROGRESS_INTERVAL_MS, runTasks, selectWorkerTools, workerArgs, type Progress, type Selection, type Worker } from "./worker.ts";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const Results = Type.Array(Type.Object({
  task: Type.String(),
  preset: Type.String(),
  status: Type.Union([Type.Literal("success"), Type.Literal("failed"), Type.Literal("cancelled")]),
  output: Type.String(),
}));

export function buildWorkers(tasks: Task[], presets: Array<Preset | undefined>, pi: ExtensionAPI, ctx: ExtensionContext): Worker[] {
  // Calculate Pi settings only when a Pi worker is needed.
  let piDefaults: { invocation: ReturnType<typeof piInvocation>; names: string[]; searchExtension?: string } | undefined;
  return tasks.map((task, index) => {
    const preset = presets[index];
    const base = { ...task, cwd: ctx.cwd, prompt: preset?.prompt };
    if (preset && "command" in preset) return { ...base, file: preset.command, args: preset.args ?? [] };

    let model = ctx.model;
    if (preset?.model) {
      const slash = preset.model.indexOf("/");
      model = ctx.modelRegistry.find(preset.model.slice(0, slash), preset.model.slice(slash + 1));
      if (!model) throw new Error(`delegate: no exact Pi model ${preset.model} for preset ${task.preset}.`);
    }
    if (!model) throw new Error(`delegate: preset ${task.preset} requires an active Pi model.`);
    piDefaults ??= { invocation: piInvocation(), ...selectWorkerTools(pi.getActiveTools(), pi.getAllTools()) };
    const selection: Selection = {
      provider: model.provider, model: model.id, api: model.api,
      thinking: preset?.thinking ?? ctx.thinkingLevel ?? pi.getThinkingLevel(), tools: piDefaults.names,
    };
    return {
      ...base, selection, file: piDefaults.invocation.file,
      args: [...piDefaults.invocation.args, ...workerArgs(selection, piDefaults.searchExtension)],
    };
  });
}

function progressText({ completed, total, seconds }: Progress) {
  return `${completed}/${total} finished · ${seconds}s`;
}

function displayText(value: string) {
  return stripVTControlCharacters(value).replace(/\r\n?/g, "\n").trim();
}

function compactText(value: string) {
  return displayText(value).replace(/\s+/g, " ");
}

export default function delegate(pi: ExtensionAPI) {
  if (configurePiWorker(pi)) return;

  let pendingApproval: { prompt: string; names: string[] } | undefined;
  let approved = new Set<string>();
  const resetApproval = () => {
    pendingApproval = undefined;
    approved = new Set<string>();
  };
  pi.on("input", (event, ctx) => {
    pendingApproval = undefined;
    // Only a direct request starting a run can select named presets; steering and extension-generated text cannot.
    if (event.source === "extension" || event.streamingBehavior || !ctx.isIdle()) return;
    const names = approvedPresets(event.text);
    if (names.length) pendingApproval = { prompt: event.text, names };
  });
  pi.on("before_agent_start", (event) => {
    const names = event.messageType === "user" && event.prompt === pendingApproval?.prompt ? pendingApproval.names : [];
    resetApproval();
    approved = new Set(names);
    if (names.length) event.systemPromptOptions.promptGuidelines.push(
      `For this request the user explicitly allows these delegate presets: ${names.join(", ")}. Use a named preset only for the work the user assigned to it; otherwise omit preset to use current.`,
    );
  });
  pi.on("agent_settled", resetApproval);
  pi.on("session_start", resetApproval);

  pi.registerTool<typeof Parameters, Progress>({
    name: "delegate",
    label: "Delegate",
    description: "Delegate one self-contained task or run several independent tasks concurrently. By default, use the current Pi model and thinking level. " +
      "Use a named preset only when the user's current request explicitly allows it with an @delegate line. " +
      "Workers run in fresh contexts and share the filesystem; they cannot see the parent conversation. Pass shared goals, decisions, and constraints in context. " +
      "Assign non-overlapping files, run dependent work sequentially, and review the results before reporting completion.",
    parameters: Parameters,
    outputSchema: Results,
    async execute(_id, input, signal, onUpdate, ctx) {
      const tasks = normalizeTasks(input);
      const workers = buildWorkers(tasks, resolvePresets(tasks, approved), pi, ctx);
      const details = await runTasks(workers, input.context, signal, onUpdate && ((progress) => onUpdate({
        content: [{ type: "text", text: progressText(progress) }], details: progress,
      })));
      return {
        content: [{ type: "text", text: JSON.stringify(details.results, null, 2) }],
        structuredContent: details.results,
        isError: details.results.every((result) => result.status !== "success"),
        details,
      };
    },
    renderCall(args, theme, ctx) {
      const card = new Container();
      card.addChild(new Text(theme.fg("toolTitle", theme.bold("delegate")), 0, 0));
      const shared = typeof args?.context === "string" ? displayText(args.context) : "";
      if (shared || ctx.argsComplete) {
        const label = theme.fg("muted", "Shared context:");
        card.addChild(ctx.expanded && shared
          ? new Text(`${label}\n${shared}`, 0, 0)
          : new TruncatedText(`${label} ${compactText(shared) || "none"}`, 0, 0));
      }
      return card;
    },
    renderResult({ content, details }, { expanded, isPartial }, theme) {
      if (!details) {
        const message = content.flatMap((part) => part.type === "text" ? [displayText(part.text)] : []).join("\n");
        return new Text(message, 0, 0);
      }

      const card = new Container();
      const statuses = details.workerStatuses;
      const failed = statuses.filter((status) => status === "failed").length;
      const cancelled = statuses.filter((status) => status === "cancelled").length;
      const summary = [progressText(details), failed ? `${failed} failed` : "", cancelled ? `${cancelled} cancelled` : ""].filter(Boolean).join(" · ");
      const spinner = SPINNER_FRAMES[Math.floor(details.elapsedMs / PROGRESS_INTERVAL_MS) % SPINNER_FRAMES.length];
      card.addChild(new Text(`${isPartial ? `${theme.fg("accent", spinner)} ` : ""}${theme.fg("muted", summary)}`, 0, 0));
      for (const [index, { task, preset }] of details.tasks.entries()) {
        const status = statuses[index] ?? "running";
        const tone = status === "success" ? "success" : status === "failed" ? "error" : status === "cancelled" ? "warning" : "muted";
        const label = `${index + 1}. ${theme.fg(tone, `[${status}]`)}${preset === "current" ? "" : ` (${preset})`}`;
        const output = details.results?.[index]?.output;
        card.addChild(expanded
          ? new Text(`${label} ${displayText(task)}${output ? `\n${displayText(output)}` : ""}`, 0, 0)
          : new TruncatedText(`${label} ${compactText(task)}`, 0, 0));
      }
      return card;
    },
  });
}
