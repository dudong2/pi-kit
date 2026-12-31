import { setTimeout as delay } from "node:timers/promises";

export async function terminateProcessGroup(pid: number | undefined): Promise<void> {
  if (!pid) return;
  // Also clean up grandchildren if the wrapper has already exited.
  try { process.kill(-pid, "SIGTERM"); } catch { return; }
  await delay(150);
  try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
}