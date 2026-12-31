import type { ServerResponse } from "node:http";
import type { AgentEventPayload } from "../infra/agent-events.js";

const MAX_EVENTS = 200;
const MAX_BYTES = 64 * 1024;
const THINKING_INTERVAL_MS = 250;

function frame(data: Record<string, unknown>) {
  return `event: openclaw.progress\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Projects only the opt-in public progress contract, never raw event metadata. */
export function createOpenAiHttpProgress(res: ServerResponse, isClosed: () => boolean) {
  const thinkingBudget = { count: 0, bytes: 0, exhausted: false };
  const stepBudget = { count: 0, bytes: 0, exhausted: false };
  let disposed = false;
  let runReported = false;
  let nextTool = 0;
  let nextThinking = 0;
  let thinking: { id: string; end: string } | undefined;
  let pendingThinking = "";
  let pendingBytes = 0;
  let thinkingFull = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tools = new Map<string, { id: string; name: string; end: string }>();
  const canWrite = () => !disposed && !isClosed() && !res.destroyed && !res.writableEnded;
  const write = (value: string) => {
    if (canWrite()) {
      res.write(value);
    }
  };
  // Charge ends at admission so later deltas/steps cannot consume their capacity.
  const admit = (budget: typeof stepBudget, ...frames: string[]) => {
    if (budget.exhausted || !canWrite()) {
      return false;
    }
    const size = frames.reduce((sum, value) => sum + Buffer.byteLength(value), 0);
    if (budget.count + frames.length > MAX_EVENTS || budget.bytes + size > MAX_BYTES) {
      budget.exhausted = true;
      return false;
    }
    budget.count += frames.length;
    budget.bytes += size;
    return true;
  };
  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const flushThinking = () => {
    clearTimer();
    if (!pendingThinking) {
      return;
    }
    const id = thinking?.id ?? `thinking-${nextThinking + 1}`;
    const delta = frame({ kind: "thinking", phase: "delta", id, text: pendingThinking });
    const end = frame({ kind: "thinking", phase: "end", id });
    pendingThinking = "";
    pendingBytes = 0;
    if (!admit(thinkingBudget, delta, ...(thinking ? [] : [end]))) {
      return;
    }
    if (!thinking) {
      nextThinking++;
      thinking = { id, end };
    }
    write(delta);
  };
  const endThinking = () => {
    flushThinking();
    if (thinking) {
      write(thinking.end);
      thinking = undefined;
    }
  };
  const dispose = () => {
    clearTimer();
    pendingThinking = "";
    pendingBytes = 0;
    thinking = undefined;
    tools.clear();
    disposed = true;
  };
  return {
    start(traceId?: string) {
      if (!traceId || runReported || !canWrite()) {
        return;
      }
      runReported = true;
      write(frame({ kind: "run", phase: "start", id: traceId }));
    },
    finish() {
      endThinking();
      // A run can fail without publishing tool results. Close only admitted starts.
      for (const tool of tools.values()) {
        write(tool.end);
      }
      dispose();
    },
    dispose,
    onEvent(event: AgentEventPayload) {
      if (!canWrite()) {
        return;
      }
      const { stream, data } = event;
      if (stream === "tool") {
        const { name, toolCallId, phase } = data;
        if (
          typeof name !== "string" ||
          !/^[a-zA-Z0-9_.:-]{1,128}$/.test(name) ||
          typeof toolCallId !== "string" ||
          !toolCallId ||
          (phase !== "start" && phase !== "result")
        ) {
          return;
        }
        if (phase === "start") {
          endThinking();
        } else {
          flushThinking();
        }
        if (phase === "result") {
          const tool = tools.get(toolCallId);
          if (tool) {
            write(
              frame({
                kind: "tool",
                phase: "end",
                id: tool.id,
                name: tool.name,
                ok: data.isError !== true,
              }),
            );
            tools.delete(toolCallId);
          }
        } else if (!tools.has(toolCallId)) {
          const id = `tool-${nextTool + 1}`;
          const start = frame({ kind: "tool", phase: "start", id, name });
          const end = frame({ kind: "tool", phase: "end", id, name, ok: false });
          if (admit(stepBudget, start, end)) {
            nextTool++;
            tools.set(toolCallId, { id, name, end });
            write(start);
          }
        }
      } else if (stream === "thinking" && typeof data.delta === "string" && data.delta) {
        if (thinkingBudget.exhausted || thinkingFull) {
          return;
        }
        const size = Buffer.byteLength(JSON.stringify(data.delta)) - 2;
        const id = thinking?.id ?? `thinking-${nextThinking + 1}`;
        const overhead =
          Buffer.byteLength(frame({ kind: "thinking", phase: "delta", id, text: "" })) +
          (thinking ? 0 : Buffer.byteLength(frame({ kind: "thinking", phase: "end", id })));
        // Bound the pending frame, including escaping, before the producer yields.
        if (thinkingBudget.bytes + overhead + pendingBytes + size > MAX_BYTES) {
          thinkingFull = true;
          return;
        }
        pendingThinking += data.delta;
        pendingBytes += size;
        timer ??= setTimeout(flushThinking, THINKING_INTERVAL_MS);
      } else if (stream === "plan") {
        const phase = data.phase === "update" ? "delta" : data.phase;
        if (phase === "start" || phase === "end" || phase === "delta") {
          flushThinking();
          const value = frame({ kind: "plan", phase, id: "plan-1" });
          if (admit(stepBudget, value)) {
            write(value);
          }
        }
      }
    },
  };
}
