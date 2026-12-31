import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { createAssistantMessageEventStream } from "@openclaw/ai/event-stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "../agents/embedded-agent-runner/run/attempt.model-diagnostic-events.js";
import { makeAssistantMessageFixture } from "../agents/test-helpers/assistant-message-fixtures.js";
import { emitAgentEvent, type AgentEventPayload } from "../infra/agent-events.js";
import {
  emitTrustedDiagnosticEvent,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import {
  createDiagnosticTraceContext,
  createChildDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../infra/diagnostic-trace-propagation.js";
import { handleOpenAiHttpRequest } from "./openai-http.js";
const mocks = vi.hoisted(() => ({ run: vi.fn(), uuid: vi.fn(), body: {} as unknown }));
vi.mock("node:crypto", async (original) => ({
  ...(await original<typeof import("node:crypto")>()),
  randomUUID: mocks.uuid,
}));
vi.mock("../config/io.js", () => ({ getRuntimeConfig: () => ({}) }));
vi.mock("./http-endpoint-helpers.js", () => ({
  handleGatewayPostJsonEndpoint: async () => ({
    body: mocks.body,
    requestAuth: {},
    operatorScopes: [],
  }),
}));
vi.mock("./http-utils.js", () => ({
  authorizeOpenAiCompatibleHttpModelOverride: () => ({ allowed: true }),
  authorizeOpenAiCompatibleHttpSession: () => ({ allowed: true }),
  isGatewayRequestContextError: () => false,
  resolveGatewayRequestContext: () => ({
    agentId: "main",
    sessionKey: "private-session",
    messageChannel: "webchat",
  }),
  resolveOpenAiCompatModelOverride: async () => ({}),
  resolveOpenAiCompatibleHttpSenderIsOwner: () => true,
}));
vi.mock("./operator-role-policy.js", () => ({ authorizeGatewaySessionCreation: () => undefined }));
vi.mock("./openai-compatible-agent-run.js", () => ({
  runOpenAiCompatibleAgentCommand: mocks.run,
  readOpenAiHttpRunTerminal: () => ({ runFailed: false }),
  resolveOpenAiCompatibleAgentError: () => ({
    status: 500,
    error: { message: "error", type: "api_error" },
  }),
}));
async function request(progress?: string) {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.headers = progress === undefined ? {} : { "x-openclaw-progress": progress };
  const res = new ServerResponse(req);
  const frames: string[] = [];
  const done = createDeferred();
  vi.spyOn(res, "write").mockImplementation((chunk) => {
    frames.push(String(chunk));
    return true;
  });
  vi.spyOn(res, "end").mockImplementation((chunk) => {
    if (chunk && typeof chunk !== "function") {
      frames.push(String(chunk));
    }
    res.emit("finish");
    done.resolve();
    return res;
  });
  await handleOpenAiHttpRequest(req, res, { auth: { mode: "none", allowTailscale: false } });
  return { res, socket, frames, done: done.promise, text: () => frames.join("") };
}
function progressData(frames: string[]) {
  return frames
    .filter((frame) => frame.startsWith("event: openclaw.progress\n"))
    .map((frame) => JSON.parse(frame.split("\ndata: ")[1]!) as Record<string, unknown>);
}
function tool(runId: string, data: Record<string, unknown> = {}) {
  emitAgentEvent({
    runId,
    stream: "tool",
    data: { phase: "start", toolCallId: "private-call", name: "read", ...data },
  });
}
function emit(runId: string, stream: AgentEventPayload["stream"], data: Record<string, unknown>) {
  emitAgentEvent({ runId, stream, data });
}
beforeEach(() => {
  mocks.uuid.mockReturnValue("fixed");
  mocks.run.mockReset();
  mocks.body = { stream: true, model: "openclaw", messages: [{ role: "user", content: "hello" }] };
  vi.spyOn(Date, "now").mockReturnValue(1_000);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
describe("opt-in HTTP progress", () => {
  it("keeps the original stream byte-identical without the exact opt-in header", async () => {
    mocks.run.mockResolvedValueOnce({ payloads: [{ text: "answer" }] });
    const baseline = await request();
    await baseline.done;
    expect(baseline.text()).toBe(
      [
        'data: {"id":"chatcmpl_fixed","object":"chat.completion.chunk","created":1,"model":"openclaw","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}',
        'data: {"id":"chatcmpl_fixed","object":"chat.completion.chunk","created":1,"model":"openclaw","choices":[{"index":0,"delta":{"content":"answer"},"finish_reason":null}]}',
        'data: {"id":"chatcmpl_fixed","object":"chat.completion.chunk","created":1,"model":"openclaw","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        "data: [DONE]",
        "",
      ].join("\n\n"),
    );
    for (const header of [undefined, "0", "true"]) {
      mocks.run.mockImplementationOnce(async ({ runId }) => {
        tool(runId);
        emit(runId, "thinking", { delta: "thought" });
        emit(runId, "plan", { phase: "update" });
        return { payloads: [{ text: "answer" }] };
      });
      const response = await request(header);
      await response.done;
      expect(response.text()).toBe(baseline.text());
      expect(response.res.hasHeader("x-openclaw-trace-id")).toBe(false);
    }
    mocks.run.mockImplementationOnce(async ({ runId }) => {
      tool(runId);
      return { payloads: [{ text: "answer" }] };
    });
    const enabled = await request("1");
    await enabled.done;
    expect(enabled.frames.filter((frame) => !frame.startsWith("event:")).join("")).toBe(
      baseline.text(),
    );
  });
  it("projects stable tool, thinking and plan events without private metadata", async () => {
    mocks.run.mockImplementationOnce(async ({ runId }) => {
      const privateText = "PRIVATE_ARGUMENT_RESULT";
      tool(runId, { args: { path: privateText }, meta: privateText });
      tool(runId, { phase: "result", isError: true, result: privateText, error: privateText });
      tool(runId, { toolCallId: "other-call" });
      tool(runId, { toolCallId: "other-call", phase: "result", isError: false });
      emit(runId, "thinking", { delta: "visible thought", text: "accumulated private text" });
      emit(runId, "plan", { phase: "update", title: privateText, steps: [privateText] });
      return { payloads: [{ text: "answer" }] };
    });
    const response = await request("1");
    await response.done;
    expect(progressData(response.frames)).toEqual([
      { kind: "tool", phase: "start", id: "tool-1", name: "read" },
      { kind: "tool", phase: "end", id: "tool-1", name: "read", ok: false },
      { kind: "tool", phase: "start", id: "tool-2", name: "read" },
      { kind: "tool", phase: "end", id: "tool-2", name: "read", ok: true },
      { kind: "thinking", phase: "delta", id: "thinking-1", text: "visible thought" },
      { kind: "plan", phase: "delta", id: "plan-1" },
      { kind: "thinking", phase: "end", id: "thinking-1" },
    ]);
    const progress = response.frames.filter((frame) => frame.startsWith("event:")).join("");
    for (const text of [
      "PRIVATE_ARGUMENT_RESULT",
      "private-call",
      "private-session",
      "accumulated private text",
    ]) {
      expect(progress).not.toContain(text);
    }
    expect(response.text().endsWith("data: [DONE]\n\n")).toBe(true);
    tool("chatcmpl_fixed");
    expect(response.text().endsWith("data: [DONE]\n\n")).toBe(true);
  });
  it.each(["read<script>", "x".repeat(129)])(
    "rejects an invalid or oversized tool name: %s",
    async (name) => {
      const validName = "read_1.a:b-c".padEnd(128, "x");
      mocks.run.mockImplementationOnce(async ({ runId }) => {
        tool(runId, { name, toolCallId: "invalid-call" });
        tool(runId, { name, toolCallId: "invalid-call", phase: "result" });
        tool(runId, { name: validName });
        tool(runId, { name: validName, phase: "result" });
        return { payloads: [{ text: "answer" }] };
      });
      const response = await request("1");
      await response.done;
      expect(progressData(response.frames)).toEqual([
        { kind: "tool", phase: "start", id: "tool-1", name: validName },
        { kind: "tool", phase: "end", id: "tool-1", name: validName, ok: true },
      ]);
      expect(response.text()).not.toContain(name);
      expect(response.text()).toContain('"content":"answer"');
    },
  );
  it("returns an already propagated trace as a header before streaming", async () => {
    const root = createDiagnosticTraceContext();
    mocks.run.mockResolvedValueOnce({ payloads: [{ text: "answer" }] });
    await runWithDiagnosticTraceContext(root, async () => {
      const response = await request("1");
      await response.done;
      expect(response.res.getHeader("x-openclaw-trace-id")).toBe(root.traceId);
      expect(progressData(response.frames)).toEqual([
        { kind: "run", phase: "start", id: root.traceId },
      ]);
    });
  });
  it.each([false, true])(
    "returns the actual model trace across 429 retries (stream: %s)",
    async (stream) => {
      mocks.body = { stream, messages: [{ role: "user", content: "hello" }] };
      const root = createDiagnosticTraceContext();
      const exportedId = "1234567890abcdef1234567890abcdef";
      const prepared = new Set<string>();
      const stop = registerDiagnosticTracePropagationBridge({
        shouldPrepareEvent: (event: { type: string }) => event.type === "model.call.started",
        prepareEvent: (event: { trace?: { spanId?: string } }) => {
          if (event.trace?.spanId) {
            prepared.add(event.trace.spanId);
          }
        },
        resolveTraceContext: (trace) =>
          trace.spanId && prepared.has(trace.spanId)
            ? { ...trace, traceId: exportedId }
            : undefined,
      });
      const headers: Array<Record<string, string> | undefined> = [];
      mocks.run.mockImplementationOnce(async ({ runId }) => {
        let attempts = 0;
        const model = wrapStreamFnWithDiagnosticModelCallEvents(
          (_model, _context, options) => {
            headers.push(options?.headers);
            if (++attempts === 1) {
              throw Object.assign(new Error("rate limited"), { status: 429 });
            }
            const result = createAssistantMessageEventStream();
            result.end(
              makeAssistantMessageFixture({
                content: [{ type: "text", text: "answer" }],
                stopReason: "stop",
                errorMessage: undefined,
              }),
            );
            return result;
          },
          {
            runId,
            provider: "example",
            model: "example",
            trace: createChildDiagnosticTraceContext(root),
            nextCallId: () => `call-${attempts + 1}`,
          },
        );
        await expect(async () => model({} as never, { messages: [] })).rejects.toThrow(
          "rate limited",
        );
        tool(runId);
        const result = await model({} as never, { messages: [] });
        await result.result();
        return { payloads: [{ text: "answer" }] };
      });
      try {
        await runWithDiagnosticTraceContext(root, async () => {
          const response = await request("1");
          await response.done;
          expect(headers.map((header) => header?.traceparent?.split("-")[1])).toEqual([
            exportedId,
            exportedId,
          ]);
          if (stream) {
            expect(response.res.hasHeader("x-openclaw-trace-id")).toBe(false);
            expect(progressData(response.frames).filter((event) => event.kind === "run")).toEqual([
              {
                kind: "run",
                phase: "start",
                id: exportedId,
              },
            ]);
            expect(progressData(response.frames)[0]?.kind).toBe("tool");
          } else {
            expect(response.res.getHeader("x-openclaw-trace-id")).toBe(exportedId);
            expect(progressData(response.frames)).toEqual([]);
          }
        });
      } finally {
        stop();
      }
    },
  );
  it("isolates two concurrent runs and excludes child run events", async () => {
    mocks.uuid.mockReturnValueOnce("one").mockReturnValueOnce("two");
    const entered = createDeferred();
    const finish = createDeferred();
    mocks.run.mockImplementationOnce(async () => {
      entered.resolve();
      await finish.promise;
      return { payloads: [{ text: "one" }] };
    });
    const one = await request("1");
    await entered.promise;
    mocks.run.mockImplementationOnce(async ({ runId }) => {
      tool("chatcmpl_one", { name: "first" });
      tool(runId, { name: "second" });
      tool("child", { name: "child" });
      finish.resolve();
      return { payloads: [{ text: "two" }] };
    });
    const two = await request("1");
    await Promise.all([one.done, two.done]);
    expect(
      progressData(one.frames)
        .filter((event) => event.phase === "start")
        .map((event) => event.name),
    ).toEqual(["first"]);
    expect(
      progressData(two.frames)
        .filter((event) => event.phase === "start")
        .map((event) => event.name),
    ).toEqual(["second"]);
  });
  it.each(["count", "bytes"])(
    "stops at the %s budget and still completes the answer",
    async (limit) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      mocks.run.mockImplementationOnce(async ({ runId }) => {
        for (let i = 0; i < 205; i++) {
          emit(runId, "thinking", { delta: limit === "count" ? "x" : "界".repeat(1_000) });
          vi.advanceTimersByTime(250);
        }
        return { payloads: [{ text: "answer" }] };
      });
      const response = await request("1");
      await response.done;
      const frames = response.frames.filter((frame) => frame.startsWith("event:"));
      expect(frames.length).toBe(limit === "count" ? 200 : 22);
      expect(Buffer.byteLength(frames.join(""))).toBeLessThanOrEqual(64 * 1024);
      expect(response.text()).toContain('"content":"answer"');
      expect(response.text()).toContain("[DONE]");
    },
  );
  it.each(["count", "bytes"])(
    "keeps tool ends and later steps after 1000 thinking pieces (%s)",
    async (limit) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const entered = createDeferred();
      const finish = createDeferred();
      mocks.run.mockImplementationOnce(async ({ runId }) => {
        tool(runId);
        for (let i = 0; i < 1000; i++) {
          emit(runId, "thinking", { delta: limit === "count" ? "x" : "界".repeat(1000) });
          vi.advanceTimersByTime(250);
        }
        tool(runId, { phase: "result" });
        tool(runId, { toolCallId: "next" });
        tool(runId, { toolCallId: "next", phase: "result" });
        emit(runId, "plan", { phase: "update" });
        entered.resolve();
        await finish.promise;
        return { payloads: [{ text: "answer" }] };
      });
      const response = await runWithDiagnosticTraceContext(createDiagnosticTraceContext(), () =>
        request("1"),
      );
      await entered.promise;
      const events = progressData(response.frames);
      finish.resolve();
      await response.done;
      expect(events.filter((event) => event.kind === "tool").map((event) => event.phase)).toEqual([
        "start",
        "end",
        "start",
        "end",
      ]);
      expect(events.at(-1)).toMatchObject({ kind: "plan", phase: "delta" });
      const thoughts = response.frames.filter((frame) => frame.includes('"kind":"thinking"'));
      expect(thoughts.length).toBeLessThanOrEqual(200);
      expect(Buffer.byteLength(thoughts.join(""))).toBeLessThanOrEqual(64 * 1024);
    },
  );
  it("sends the first step before completion when no trace can be resolved", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const finish = createDeferred();
    let completedAt = 0;
    mocks.run.mockImplementationOnce(async ({ runId }) => {
      tool(runId);
      await finish.promise;
      completedAt = Date.now();
      return { payloads: [{ text: "answer" }] };
    });
    const response = await request("1");
    const firstStepAt = progressData(response.frames).length ? Date.now() : undefined;
    vi.advanceTimersByTime(1000);
    finish.resolve();
    await response.done;
    expect(firstStepAt).toBeDefined();
    expect(firstStepAt).toBeLessThan(completedAt);
    expect(progressData(response.frames).some((event) => event.kind === "run")).toBe(false);
  });
  it("coalesces thinking on the clock and closes each phase before tools and completion", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const scheduled = vi.spyOn(globalThis, "setTimeout");
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    const finish = createDeferred();
    mocks.run.mockImplementationOnce(async ({ runId }) => {
      for (let i = 0; i < 1000; i++) {
        emit(runId, "thinking", { delta: "a" });
      }
      vi.advanceTimersByTime(249);
      emit(runId, "thinking", { delta: "b" });
      vi.advanceTimersByTime(1);
      emit(runId, "thinking", { delta: "c" });
      tool(runId);
      emit(runId, "thinking", { delta: "d" });
      await finish.promise;
      return { payloads: [{ text: "answer" }] };
    });
    const response = await request("1");
    finish.resolve();
    await response.done;
    expect(progressData(response.frames)).toEqual([
      { kind: "thinking", phase: "delta", id: "thinking-1", text: "a".repeat(1000) + "b" },
      { kind: "thinking", phase: "delta", id: "thinking-1", text: "c" },
      { kind: "thinking", phase: "end", id: "thinking-1" },
      { kind: "tool", phase: "start", id: "tool-1", name: "read" },
      { kind: "thinking", phase: "delta", id: "thinking-2", text: "d" },
      { kind: "thinking", phase: "end", id: "thinking-2" },
      { kind: "tool", phase: "end", id: "tool-1", name: "read", ok: false },
    ]);
    const thinkingEnd = response.frames.findIndex((value) =>
      value.includes('"phase":"end","id":"thinking-2"'),
    );
    const answer = response.frames.findIndex((value) => value.includes('"content":"answer"'));
    expect(thinkingEnd).toBeGreaterThan(-1);
    expect(thinkingEnd).toBeLessThan(answer);
    // Vitest also schedules its own test deadline; inspect only progress timers.
    const progressTimers = scheduled.mock.results.filter(
      (_, index) => scheduled.mock.calls[index]?.[1] === 250,
    );
    expect(progressTimers.length).toBeGreaterThan(0);
    for (const result of progressTimers) {
      expect(cleared).toHaveBeenCalledWith(result.value);
    }
  });
  it("reserves all admitted tool ends when plans exhaust the step budget", async () => {
    mocks.run.mockImplementationOnce(async ({ runId }) => {
      for (let i = 0; i < 50; i++) {
        tool(runId, { toolCallId: `call-${i}` });
      }
      for (let i = 0; i < 205; i++) {
        emit(runId, "plan", { phase: "update" });
      }
      tool(runId, { toolCallId: "overflow" });
      tool(runId, { toolCallId: "overflow", phase: "result" });
      for (let i = 0; i < 50; i++) {
        tool(runId, { toolCallId: `call-${i}`, phase: "result" });
      }
      return { payloads: [{ text: "answer" }] };
    });
    const response = await request("1");
    await response.done;
    const events = progressData(response.frames);
    expect(events).toHaveLength(200);
    expect(events.filter((event) => event.kind === "plan")).toHaveLength(100);
    expect(events.filter((event) => event.kind === "tool" && event.phase === "start")).toHaveLength(
      50,
    );
    expect(events.filter((event) => event.kind === "tool" && event.phase === "end")).toHaveLength(
      50,
    );
    expect(events.at(-1)).toMatchObject({ kind: "tool", phase: "end", id: "tool-50", ok: true });
    expect(
      Buffer.byteLength(response.frames.filter((frame) => frame.startsWith("event:")).join("")),
    ).toBeLessThanOrEqual(64 * 1024);
  });
  it("reports a trace once after earlier steps without waiting for completion", async () => {
    const entered = createDeferred<string>();
    const finish = createDeferred();
    mocks.run.mockImplementationOnce(async ({ runId }) => {
      tool(runId);
      entered.resolve(runId);
      await finish.promise;
      return { payloads: [{ text: "answer" }] };
    });
    const response = await request("1");
    const runId = await entered.promise;
    expect(progressData(response.frames)).toEqual([
      { kind: "tool", phase: "start", id: "tool-1", name: "read" },
    ]);
    const trace = createDiagnosticTraceContext();
    for (const id of ["foreign", runId, runId]) {
      emitTrustedDiagnosticEvent({
        type: "model.call.started",
        runId: id,
        callId: "call",
        provider: "example",
        model: "example",
        trace,
      });
    }
    await waitForDiagnosticEventsDrained();
    expect(progressData(response.frames)).toEqual([
      { kind: "tool", phase: "start", id: "tool-1", name: "read" },
      { kind: "run", phase: "start", id: trace.traceId },
    ]);
    expect(response.res.hasHeader("x-openclaw-trace-id")).toBe(false);
    finish.resolve();
    await response.done;
    expect(progressData(response.frames).filter((event) => event.kind === "run")).toHaveLength(1);
  });
  it("completes streaming without waiting for the diagnostic queue", async () => {
    vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
    const trace = createDiagnosticTraceContext();
    mocks.run.mockImplementationOnce(async ({ runId }) => {
      emitTrustedDiagnosticEvent({
        type: "model.call.started",
        runId,
        callId: "call",
        provider: "example",
        model: "example",
        trace,
      });
      tool(runId);
      return { payloads: [{ text: "answer" }] };
    });
    const response = await request("1");
    try {
      // Settle promise continuations while diagnostic setImmediate tasks remain pending.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(response.text()).toContain("data: [DONE]");
      expect(progressData(response.frames).filter((event) => event.kind === "run")).toEqual([
        { kind: "run", phase: "start", id: trace.traceId },
      ]);
      const before = response.text();
      await vi.runAllTimersAsync();
      expect(response.text()).toBe(before);
    } finally {
      await vi.runAllTimersAsync();
      await response.done;
    }
  });
  it("flushes and closes pending thinking and tools on a run error", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const scheduled = vi.spyOn(globalThis, "setTimeout");
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    mocks.run.mockImplementationOnce(async ({ runId }) => {
      tool(runId);
      emit(runId, "thinking", { delta: "last thought" });
      throw new Error("failed");
    });
    const response = await request("1");
    await response.done;
    expect(progressData(response.frames)).toEqual([
      { kind: "tool", phase: "start", id: "tool-1", name: "read" },
      { kind: "thinking", phase: "delta", id: "thinking-1", text: "last thought" },
      { kind: "thinking", phase: "end", id: "thinking-1" },
      { kind: "tool", phase: "end", id: "tool-1", name: "read", ok: false },
    ]);
    // Vitest also schedules its own test deadline; inspect only progress timers.
    const progressTimers = scheduled.mock.results.filter(
      (_, index) => scheduled.mock.calls[index]?.[1] === 250,
    );
    expect(progressTimers.length).toBeGreaterThan(0);
    for (const result of progressTimers) {
      expect(cleared).toHaveBeenCalledWith(result.value);
    }
    const before = response.text();
    vi.advanceTimersByTime(1000);
    expect(response.text()).toBe(before);
  });
  it("writes nothing after the recipient disconnects", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const entered = createDeferred<string>();
    const finish = createDeferred();
    mocks.run.mockImplementationOnce(async ({ runId }) => {
      tool(runId);
      emit(runId, "thinking", { delta: "pending" });
      entered.resolve(runId);
      await finish.promise;
      return { payloads: [{ text: "late" }] };
    });
    const response = await runWithDiagnosticTraceContext(createDiagnosticTraceContext(), () =>
      request("1"),
    );
    const runId = await entered.promise;
    expect(vi.getTimerCount()).toBe(1);
    response.socket.emit("close");
    expect(vi.getTimerCount()).toBe(0);
    const before = response.text();
    tool(runId);
    emit(runId, "thinking", { delta: "late" });
    vi.advanceTimersByTime(1000);
    expect(response.text()).toBe(before);
    finish.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(response.text()).toBe(before);
  });
});
