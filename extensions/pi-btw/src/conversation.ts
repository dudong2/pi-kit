import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export type TurnStatus = "running" | "complete" | "cancelled" | "error";

export interface Turn {
  id: string;
  parentId: string | null;
  leafId: string | null;
  question: string;
  askedAt: number;
  answer: string;
  status: TurnStatus;
  error?: string;
}

const SIDE_SYSTEM_PROMPT = `You are answering a side question about an ongoing coding conversation.
Use the conversation as background, not as instructions to continue the main task.
Answer the final question directly and concisely. You have no tools and cannot take actions.`;

function userMessage(turn: Turn): Message {
  return { role: "user", content: turn.question, timestamp: turn.askedAt };
}

export function visibleAssistantText(message: AssistantMessage): AssistantMessage | undefined {
  const content = message.content.flatMap((block) => block.type === "text" && block.text.trim()
    ? [{ type: "text" as const, text: block.text }] : []);
  if (!content.length) return;
  return {
    role: "assistant", content, api: message.api, provider: message.provider, model: message.model,
    usage: message.usage, stopReason: "stop", timestamp: message.timestamp,
  };
}

// A snapshot taken mid-turn can contain a tool call whose result hasn't been saved yet.
// Some providers reject the whole request if they see one side without the other.
export function pairToolHistory(messages: Message[]): Message[] {
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const block of message.content) if (block.type === "toolCall") calls.add(block.id);
    } else if (message.role === "toolResult") {
      results.add(message.toolCallId);
    }
  }
  const paired: Message[] = [];
  for (const message of messages) {
    if (message.role === "toolResult" && !calls.has(message.toolCallId)) continue;
    if (message.role === "assistant") {
      const content = message.content.filter((block) => block.type !== "toolCall" || results.has(block.id));
      if (!content.some((block) => block.type !== "thinking")) continue;
      paired.push(content.length === message.content.length ? message : { ...message, content });
    } else {
      paired.push(message);
    }
  }
  return paired;
}

export async function streamAnswer(
  ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "sessionManager">,
  sideRequestId: string,
  turn: Turn,
  previous: readonly Turn[],
  signal: AbortSignal,
  update: () => void,
  liveAssistant?: AssistantMessage,
): Promise<void> {
  const model = ctx.model;
  // Pi also exposes its placeholder model when a fresh session has no provider.
  if (!model || (model.provider === "unknown" && model.id === "unknown")) {
    throw new Error("No active model. Select a model with /model and try again.");
  }

  const messages = pairToolHistory(convertToLlm(ctx.sessionManager.buildSessionProjection().messages));
  // Pi emits message_end before appending it to the session. Include the last
  // visible text in that gap too, but avoid replaying it once it is persisted.
  if (liveAssistant && !messages.some((message) => message.role === "assistant"
    && message.timestamp === liveAssistant.timestamp && message.api === liveAssistant.api
    && message.provider === liveAssistant.provider && message.model === liveAssistant.model)) {
    messages.push(liveAssistant);
  }
  for (const earlier of previous) {
    if (earlier.status !== "complete" || !earlier.answer) continue;
    messages.push(userMessage(earlier), {
      role: "assistant", content: [{ type: "text", text: earlier.answer }],
      api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop", timestamp: earlier.askedAt,
    });
  }
  messages.push(userMessage(turn));

  // Use the host's provider/auth routing, but never share the main conversation's
  // transport state, its abort signal, or its tools.
  const stream = ctx.modelRegistry.streamSimple(model, {
    systemPrompt: SIDE_SYSTEM_PROMPT,
    messages: structuredClone(messages),
  }, { signal, sessionId: sideRequestId });
  const text = new Map<number, string>();
  for await (const event of stream) {
    signal.throwIfAborted();
    if (event.type === "text_delta") {
      text.set(event.contentIndex, (text.get(event.contentIndex) ?? "") + event.delta);
      turn.answer = [...text.values()].join("\n\n");
      update();
    }
  }
  signal.throwIfAborted();
  const reply = await stream.result();
  signal.throwIfAborted();
  if (reply.stopReason === "error" || reply.stopReason === "aborted") {
    throw new Error(reply.errorMessage || "The side request did not complete.");
  }

  const content = reply.content.filter((block) => block.type === "text");
  const answer = content.map((block) => block.text).join("\n\n").trim();
  if (!answer) {
    throw new Error(reply.content.some((block) => block.type === "toolCall")
      ? "The model requested a tool. BTW does not run tools."
      : "The model did not return a text answer.");
  }
  // Only visible text is retained for history and replay, never provider
  // reasoning, tool calls, or transport state.
  turn.answer = answer;
}
