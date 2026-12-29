import type { AgentMessage } from "../agents/runtime/index.js";

const GOOGLE_TURN_ORDER_BOOTSTRAP_TEXT = "(session bootstrap)";

/** Add a synthetic user bootstrap when Google-style providers receive assistant-first turns. */
export function sanitizeGoogleAssistantFirstOrdering(messages: AgentMessage[]): AgentMessage[] {
  if (messages[0]?.role !== "assistant") {
    return messages;
  }

  // Google chat APIs reject assistant-first transcripts. The bootstrap marker
  // makes the mutation idempotent while preserving the original assistant turn.
  // Keep the boundary's timestamp prefix stable across replays, even without a recorded time.
  // Number.NaN satisfies the required number type while suppressing the boundary's timestamp prefix.
  const bootstrap: AgentMessage = {
    role: "user",
    content: GOOGLE_TURN_ORDER_BOOTSTRAP_TEXT,
    timestamp:
      messages.find((message) => Number.isFinite(message.timestamp))?.timestamp ?? Number.NaN,
  };

  return [bootstrap, ...messages];
}
