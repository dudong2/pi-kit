import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Turn } from "./conversation.ts";

const VERSION = 1;

function readTurn(line: string, sessionId: string): Turn | undefined {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    // One interrupted/corrupt append must not hide other answers.
    return;
  }
  if (!record || typeof record !== "object") return;
  const { version, sessionId: owner, id, parentId, leafId, question, askedAt, answer, status } = record as Record<string, unknown>;
  if (version !== VERSION || owner !== sessionId || typeof id !== "string"
    || (parentId !== null && typeof parentId !== "string")
    || (leafId !== null && typeof leafId !== "string")
    || typeof question !== "string" || typeof askedAt !== "number" || !Number.isFinite(askedAt)
    || typeof answer !== "string" || !answer.trim() || (status !== "complete" && status !== "cancelled")) return;
  return { id, parentId, leafId, question, askedAt, answer, status };
}

/** Separate JSONL log; the suffix keeps it out of Pi's normal session-file scan. */
export class BtwHistoryStore {
  readonly path: string;
  private readonly sessionId: string;
  private writes: Promise<void> = Promise.resolve();

  constructor(sessionFile: string, sessionId: string) {
    this.path = `${sessionFile}.btw`;
    this.sessionId = sessionId;
  }

  async load(): Promise<Turn[]> {
    let source: string;
    try {
      source = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const turns = new Map<string, Turn>();
    for (const line of source.split("\n")) {
      if (!line.trim()) continue;
      const turn = readTurn(line, this.sessionId);
      if (turn) turns.set(turn.id, turn);
    }
    return [...turns.values()];
  }

  append(turn: Turn): Promise<void> {
    const { id, parentId, leafId, question, askedAt, answer, status } = turn;
    if ((status !== "complete" && status !== "cancelled") || !answer.trim()) return Promise.resolve();
    // A leading delimiter lets a later append recover from an incomplete last record.
    const line = `\n${JSON.stringify({ version: VERSION, sessionId: this.sessionId, id, parentId, leafId, question, askedAt, answer, status })}\n`;
    const write = this.writes.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await appendFile(this.path, line, { encoding: "utf8", mode: 0o600 });
    });
    this.writes = write.catch(() => {});
    return write;
  }

  flush(): Promise<void> {
    return this.writes;
  }
}
