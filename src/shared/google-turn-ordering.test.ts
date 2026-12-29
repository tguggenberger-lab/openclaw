import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "../agents/runtime/index.js";
import {
  makeAgentAssistantMessage,
  makeAgentUserMessage,
} from "../agents/test-helpers/agent-message-fixtures.js";
import { sanitizeGoogleAssistantFirstOrdering } from "./google-turn-ordering.js";

describe("sanitizeGoogleAssistantFirstOrdering", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the bootstrap identical across runs in different minutes", () => {
    vi.useFakeTimers();
    const timestamp = Date.parse("2026-10-09T10:00:00Z");
    const messages = [
      makeAgentAssistantMessage({ content: [{ type: "text", text: "Hello" }], timestamp }),
    ];

    vi.setSystemTime(new Date("2026-10-09T10:01:00Z"));
    const first = sanitizeGoogleAssistantFirstOrdering(messages);
    vi.setSystemTime(new Date("2026-10-09T10:03:00Z"));
    const second = sanitizeGoogleAssistantFirstOrdering(messages);

    expect(second[0]).toEqual(first[0]);
    expect(first[0]).toEqual({ role: "user", content: "(session bootstrap)", timestamp });
    expect(first.slice(1)).toEqual(messages);
    expect(messages).toHaveLength(1);
  });

  it.each([undefined, Number.NaN, Infinity, -Infinity])(
    "uses the first finite timestamp in history when the first timestamp is %s",
    (timestamp) => {
      const recordedTimestamp = Date.parse("2026-10-09T10:00:00Z");
      const messages = [
        makeAgentAssistantMessage({ content: [], timestamp }),
        makeAgentUserMessage({ content: "Hello", timestamp: recordedTimestamp }),
        makeAgentUserMessage({ content: "Later turn", timestamp: recordedTimestamp - 60_000 }),
      ];

      expect(sanitizeGoogleAssistantFirstOrdering(messages)[0]).toEqual({
        role: "user",
        content: "(session bootstrap)",
        timestamp: recordedTimestamp,
      });
    },
  );

  it.each([123, Number.NaN])(
    "skips string timestamps before a numeric timestamp of %s",
    (timestamp) => {
      const messages: AgentMessage[] = [
        makeAgentAssistantMessage({ content: [], timestamp: Number.NaN }),
        {
          role: "compactionSummary",
          summary: "Earlier conversation",
          tokensBefore: 100,
          timestamp: "1717570800000",
        },
        makeAgentUserMessage({ content: "Hello", timestamp }),
      ];

      const result = sanitizeGoogleAssistantFirstOrdering(messages);

      expect(result[0]).toEqual({ role: "user", content: "(session bootstrap)", timestamp });
      expect(result.slice(1)).toEqual(messages);
    },
  );

  it.each([undefined, Number.NaN, Infinity, -Infinity])(
    "uses a fixed fallback when no timestamp is finite (first: %s)",
    (timestamp) => {
      vi.useFakeTimers();
      const messages = [makeAgentAssistantMessage({ content: [], timestamp })];

      vi.setSystemTime(new Date("2026-10-09T10:01:00Z"));
      const first = sanitizeGoogleAssistantFirstOrdering(messages);
      vi.setSystemTime(new Date("2026-10-09T10:03:00Z"));
      const second = sanitizeGoogleAssistantFirstOrdering(messages);

      expect(second[0]).toEqual(first[0]);
      expect(first[0]).toEqual({
        role: "user",
        content: "(session bootstrap)",
        timestamp: Number.NaN,
      });
    },
  );

  it("leaves user-first histories unchanged", () => {
    const messages = [makeAgentUserMessage({ content: "Hello", timestamp: 123 })];

    expect(sanitizeGoogleAssistantFirstOrdering(messages)).toBe(messages);
    expect(messages).toEqual([{ role: "user", content: "Hello", timestamp: 123 }]);
  });

  it("does not add another bootstrap when called on sanitized history", () => {
    const messages = sanitizeGoogleAssistantFirstOrdering([
      makeAgentAssistantMessage({ content: [] }),
    ]);

    expect(sanitizeGoogleAssistantFirstOrdering(messages)).toBe(messages);
    expect(messages).toHaveLength(2);
  });
});
