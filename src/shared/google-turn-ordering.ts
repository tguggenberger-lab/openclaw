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
  const bootstrap: AgentMessage = {
    role: "user",
    content: GOOGLE_TURN_ORDER_BOOTSTRAP_TEXT,
    timestamp: Number.isFinite(messages[0].timestamp) ? messages[0].timestamp : 0,
  };

  return [bootstrap, ...messages];
}
