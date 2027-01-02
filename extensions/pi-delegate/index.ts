import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Text, TruncatedText } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { registerDelegateCommand } from "./command.ts";
import { normalizeTasks, Parameters, type Preset, type Task } from "./presets.ts";
import { configurePiWorker, piInvocation, PROGRESS_INTERVAL_MS, runTasks, selectWorkerTools, workerArgs, type Progress, type Selection, type Worker } from "./worker.ts";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const Results = Type.Array(Type.Object({
  task: Type.String(),
  preset: Type.String(),
  status: Type.Union([Type.Literal("success"), Type.Literal("failed"), Type.Literal("cancelled")]),
  output: Type.String(),
}));

export function buildWorkers(tasks: Task[], preset: Preset | undefined, pi: ExtensionAPI, ctx: ExtensionContext): Worker[] {
  if (tasks.length === 0) return [];
  const base = { cwd: ctx.cwd, prompt: preset?.prompt };
  if (preset && "command" in preset) {
    return tasks.map((task) => ({ ...task, ...base, file: preset.command, args: preset.args ?? [] }));
  }

  let model = ctx.model;
  if (preset?.model) {
    const slash = preset.model.indexOf("/");
    model = ctx.modelRegistry.find(preset.model.slice(0, slash), preset.model.slice(slash + 1));
    if (!model) throw new Error(`delegate: no exact Pi model ${preset.model} for preset ${tasks[0].preset}.`);
  }
  if (!model) throw new Error(`delegate: preset ${tasks[0].preset} requires an active Pi model.`);
  const { names, searchExtension } = selectWorkerTools(pi.getActiveTools(), pi.getAllTools());
  const selection: Selection = {
    provider: model.provider, model: model.id, api: model.api,
    thinking: preset?.thinking ?? ctx.thinkingLevel ?? pi.getThinkingLevel(), tools: names,
  };
  const invocation = piInvocation();
  const args = [...invocation.args, ...workerArgs(selection, searchExtension)];
  return tasks.map((task) => ({ ...task, ...base, selection, file: invocation.file, args }));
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

  const command = registerDelegateCommand(pi);

  pi.registerTool<typeof Parameters, Progress>({
    name: "delegate",
    label: "Delegate",
    description: "Delegate one self-contained task or run several independent tasks concurrently. By default, use the current Pi model and thinking level. " +
      "The user's /delegate --preset choice applies to every worker in that turn; otherwise use current. Omit preset arguments. " +
      "Workers run in fresh contexts and share the filesystem; they cannot see the parent conversation. Pass shared goals, decisions, and constraints in context. " +
      "Assign non-overlapping files, run dependent work sequentially, and review the results before reporting completion.",
    parameters: Parameters,
    outputSchema: Results,
    async execute(_id, input, signal, onUpdate, ctx) {
      const { name, config } = command.selection();
      const workers = buildWorkers(normalizeTasks(input, name), config, pi, ctx);
      command.markDispatched();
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
