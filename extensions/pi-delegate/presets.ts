import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const PRESET_NAME = "[A-Za-z0-9][A-Za-z0-9_-]*";
const presetNamePattern = new RegExp(`^${PRESET_NAME}$`);
const approvalPattern = new RegExp(`^@delegate((?:[\\t ]+${PRESET_NAME})+)[\\t ]*$`);
const PresetName = Type.String({ pattern: presetNamePattern.source });
const TaskText = Type.String({ pattern: "\\S" });
const Thinking = Type.Union([
  Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"), Type.Literal("medium"),
  Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max"),
]);
const PiPreset = Type.Object({
  model: Type.Optional(Type.String({ pattern: "^[^\\s/]+/[^\\s]+$" })),
  thinking: Type.Optional(Thinking),
  prompt: Type.Optional(Type.String()),
}, { additionalProperties: false });
const CommandPreset = Type.Object({
  command: Type.String({ minLength: 1, pattern: "^[^\\u0000]+$" }),
  args: Type.Optional(Type.Array(Type.String({ pattern: "^[^\\u0000]*$" }))),
  prompt: Type.Optional(Type.String()),
}, { additionalProperties: false });
const Preset = Type.Union([PiPreset, CommandPreset]);
const Config = Type.Object({ presets: Type.Record(Type.String(), Type.Unknown()) }, { additionalProperties: false });

export type Preset = Static<typeof Preset>;
export type Task = { task: string; preset: string };

export const Parameters = Type.Object({
  context: Type.Optional(Type.String({ description: "Shared goal, decisions and constraints, not the full parent conversation." })),
  task: Type.Optional(TaskText),
  preset: Type.Optional(PresetName),
  tasks: Type.Optional(Type.Array(Type.Union([
    TaskText,
    Type.Object({ task: TaskText, preset: Type.Optional(PresetName) }, { additionalProperties: false }),
  ]), { minItems: 1, description: "Independent tasks to run together. Omit preset to use current." })),
}, { additionalProperties: false });

export function normalizeTasks(input: unknown): Task[] {
  if (!Value.Check(Parameters, input) || (input.task !== undefined) === (input.tasks !== undefined) ||
    (input.tasks !== undefined && input.preset !== undefined)) {
    throw new Error("delegate: provide either task with an optional preset, or a non-empty tasks array with optional per-task presets.");
  }
  return input.tasks?.map((item) => typeof item === "string" ? { task: item, preset: "current" }
    : { task: item.task, preset: item.preset ?? "current" }) ?? [{ task: input.task!, preset: input.preset ?? "current" }];
}

export function approvedPresets(prompt: string): string[] {
  const firstLine = prompt.split(/\r?\n/, 1)[0];
  const names = approvalPattern.exec(firstLine)?.[1].trim().split(/\s+/) ?? [];
  return [...new Set(names.filter((name) => name !== "current"))];
}

export function loadPresets(path = join(getAgentDir(), "delegate.json")): Map<string, Preset> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw new Error(`delegate: could not read ${path}: ${(error as NodeJS.ErrnoException).code ?? "read failed"}.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`delegate: ${path} is not valid JSON.`);
  }
  if (!Value.Check(Config, parsed)) throw new Error(`delegate: ${path} must contain a presets object.`);
  const presets = new Map<string, Preset>();
  for (const [name, preset] of Object.entries(parsed.presets)) {
    if (name === "current" || !presetNamePattern.test(name)) throw new Error(`delegate: invalid or reserved preset name ${JSON.stringify(name)} in ${path}.`);
    if (!Value.Check(Preset, preset)) throw new Error(`delegate: invalid configuration for preset ${name} in ${path}.`);
    if ("command" in preset && !isAbsolute(preset.command) && /[\\/]/.test(preset.command)) {
      throw new Error(`delegate: command for preset ${name} must be an absolute path or an executable on PATH.`);
    }
    presets.set(name, preset);
  }
  return presets;
}

export function resolvePresets(tasks: Task[], approved: ReadonlySet<string>, load = loadPresets): Array<Preset | undefined> {
  const named = tasks.filter(({ preset }) => preset !== "current");
  for (const { preset } of named) {
    if (!approved.has(preset)) throw new Error(`delegate: preset ${preset} requires @delegate ${preset} on the first line of the user's request.`);
  }
  const presets = named.length ? load() : undefined;
  return tasks.map(({ preset }) => {
    if (preset === "current") return undefined;
    const config = presets?.get(preset);
    if (!config) throw new Error(`delegate: unknown preset ${preset}. Configure it in the Pi agent directory's delegate.json.`);
    return config;
  });
}
