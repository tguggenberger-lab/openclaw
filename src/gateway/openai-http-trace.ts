import {
  hasPendingInternalDiagnosticEvent,
  onTrustedInternalDiagnosticEvent,
  type DiagnosticEventPayload,
  type DiagnosticEventMetadata,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import {
  getActiveDiagnosticTraceContext,
  parseDiagnosticTraceparent,
  type DiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { formatPropagatedDiagnosticTraceparent } from "../infra/diagnostic-trace-propagation.js";

function propagatedTraceId(trace: DiagnosticTraceContext | undefined): string | undefined {
  return parseDiagnosticTraceparent(formatPropagatedDiagnosticTraceparent(trace))?.traceId;
}

/** Observes the exporter-owned identity; diagnostic correlation ids can differ from it. */
export function createOpenAiHttpTrace(runId: string, onTraceId: (traceId: string) => void) {
  let traceId = propagatedTraceId(getActiveDiagnosticTraceContext());
  let disposed = false;
  let stop = () => {};
  const observe = (event: DiagnosticEventPayload, metadata: DiagnosticEventMetadata) => {
    if (
      disposed ||
      traceId ||
      !metadata.trusted ||
      event.type !== "model.call.started" ||
      event.runId !== runId
    ) {
      return;
    }
    const resolved = propagatedTraceId(event.trace);
    if (!resolved) {
      return;
    }
    traceId = resolved;
    stop();
    onTraceId(resolved);
  };
  if (!traceId) {
    stop = onTrustedInternalDiagnosticEvent(
      observe,
      { include: ["model.call.started"] },
      { includePrivateData: false },
    );
  }
  return {
    get traceId() {
      return traceId;
    },
    // Capture already prepared identities without delaying streaming completion for a drain.
    capturePending() {
      if (!disposed && !traceId) {
        hasPendingInternalDiagnosticEvent((event, metadata) => {
          observe(event, metadata);
          return Boolean(traceId);
        });
      }
    },
    // Non-streaming responses retain their existing pre-header diagnostic settlement.
    settle: waitForDiagnosticEventsDrained,
    dispose() {
      disposed = true;
      stop();
    },
  };
}
