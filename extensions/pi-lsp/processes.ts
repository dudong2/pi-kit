import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function absolute(value: string | undefined): string | undefined {
  return value && isAbsolute(value) ? value : undefined;
}

export function onPath(executable: string): string[] {
  return (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).map(dir => join(dir, executable));
}

export async function firstExecutable(paths: (string | undefined)[]): Promise<string | undefined> {
  for (const path of new Set(paths)) {
    if (!path) continue;
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return path;
    } catch { /* try next candidate */ }
  }
}

export async function terminateProcessGroup(pid: number | undefined): Promise<void> {
  if (!pid) return;
  // Also clean up grandchildren if the wrapper has already exited.
  try { process.kill(-pid, "SIGTERM"); } catch { return; }
  await delay(150);
  try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
}
