import { createAssistantMessageEventStream } from "@openclaw/ai/event-stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "../agents/embedded-agent-runner/run/attempt.model-diagnostic-events.js";
import { makeAssistantMessageFixture } from "../agents/test-helpers/assistant-message-fixtures.js";
import {
  emitTrustedDiagnosticEvent,
  emitDiagnosticEvent,
  resetDiagnosticEventsForTest,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../infra/diagnostic-trace-propagation.js";
import { createOpenAiHttpTrace } from "./openai-http-trace.js";

const exportedTraceId = "1234567890abcdef1234567890abcdef";

describe("OpenAI HTTP trace identity", () => {
  beforeEach(() => resetDiagnosticEventsForTest());
  afterEach(() => {
    resetDiagnosticEventsForTest();
    vi.restoreAllMocks();
  });

  it("returns the active trace before headers when no exporter translates it", () => {
    const active = createDiagnosticTraceContext();
    runWithDiagnosticTraceContext(active, () => {
      const report = vi.fn();
      const trace = createOpenAiHttpTrace("run", report);
      expect(trace.traceId).toBe(active.traceId);
      expect(report).not.toHaveBeenCalled();
      trace.dispose();
    });
  });

  it("reports the actual model trace once across a 429 retry, excluding other runs", async () => {
    const root = createDiagnosticTraceContext();
    const prepared = new Set<string>();
    const stopBridge = registerDiagnosticTracePropagationBridge({
      shouldPrepareEvent: (event: { type: string }) => event.type === "model.call.started",
      prepareEvent: (event: { trace?: { spanId?: string } }) => {
        if (event.trace?.spanId) {
          prepared.add(event.trace.spanId);
        }
      },
      resolveTraceContext: (trace) =>
        trace.spanId && prepared.has(trace.spanId)
          ? { ...trace, traceId: exportedTraceId }
          : undefined,
    });
    try {
      await runWithDiagnosticTraceContext(root, async () => {
        const report = vi.fn();
        const trace = createOpenAiHttpTrace("run", report);
        expect(trace.traceId).toBeUndefined();
        emitTrustedDiagnosticEvent({
          type: "model.call.started",
          runId: "child-run",
          callId: "child",
          provider: "example",
          model: "example",
          trace: createChildDiagnosticTraceContext(root),
        });
        await waitForDiagnosticEventsDrained();
        expect(report).not.toHaveBeenCalled();

        const headers: Array<Record<string, string> | undefined> = [];
        let attempts = 0;
        const stream = wrapStreamFnWithDiagnosticModelCallEvents(
          (_model, _context, options) => {
            headers.push(options?.headers);
            if (++attempts === 1) {
              throw Object.assign(new Error("rate limited"), { status: 429 });
            }
            const response = createAssistantMessageEventStream();
            response.end(
              makeAssistantMessageFixture({
                content: [{ type: "text", text: "done" }],
                stopReason: "stop",
                errorMessage: undefined,
              }),
            );
            return response;
          },
          {
            runId: "run",
            provider: "example",
            model: "example",
            trace: createChildDiagnosticTraceContext(root),
            nextCallId: () => `call-${attempts + 1}`,
          },
        );
        await expect(async () => stream({} as never, { messages: [] })).rejects.toThrow(
          "rate limited",
        );
        const response = await stream({} as never, { messages: [] });
        await response.result();
        await trace.settle();
        expect(headers).toHaveLength(2);
        expect(headers.map((value) => value?.traceparent?.split("-")[1])).toEqual([
          exportedTraceId,
          exportedTraceId,
        ]);
        expect(trace.traceId).toBe(exportedTraceId);
        expect(report).toHaveBeenCalledExactlyOnceWith(exportedTraceId);
        trace.dispose();
      });
    } finally {
      stopBridge();
    }
  });

  it("captures only the matching trusted prepared identity without draining diagnostics", async () => {
    vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
    const report = vi.fn();
    const trace = createOpenAiHttpTrace("run", report);
    const matching = createDiagnosticTraceContext();
    try {
      for (const [runId, trusted] of [
        ["other", true],
        ["run", false],
        ["run", true],
      ] as const) {
        const publish = trusted ? emitTrustedDiagnosticEvent : emitDiagnosticEvent;
        publish({
          type: "model.call.started",
          runId,
          callId: "call",
          provider: "example",
          model: "example",
          trace: runId === "run" && trusted ? matching : createDiagnosticTraceContext(),
        });
      }
      expect(report).not.toHaveBeenCalled();
      trace.capturePending();
      trace.capturePending();
      expect(trace.traceId).toBe(matching.traceId);
      expect(report).toHaveBeenCalledExactlyOnceWith(matching.traceId);
      await vi.runAllTimersAsync();
      expect(report).toHaveBeenCalledTimes(1);
    } finally {
      trace.dispose();
      await vi.runAllTimersAsync();
      vi.useRealTimers();
    }
  });
  it("does not report queued model identities after disposal", async () => {
    const report = vi.fn();
    const trace = createOpenAiHttpTrace("run", report);
    emitTrustedDiagnosticEvent({
      type: "model.call.started",
      runId: "run",
      callId: "call",
      provider: "example",
      model: "example",
      trace: createDiagnosticTraceContext(),
    });
    trace.dispose();
    trace.capturePending();
    await trace.settle();
    expect(report).not.toHaveBeenCalled();
  });
});
