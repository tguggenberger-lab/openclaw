import type { IncomingMessage, ServerResponse } from "node:http";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import {
  collectErrorGraphCandidates,
  extractErrorCode,
  readErrorCauses,
} from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { requesterMcpOAuthStoreKeyPrefix } from "../agents/mcp-oauth-identity.js";
import { readMcpOAuthPendingAuthorization, readMcpOAuthStore } from "../agents/mcp-oauth-store.js";
import { completeOAuthCallback } from "../agents/mcp-oauth.js";
import { resolveMcpTransportConfig } from "../agents/mcp-transport-config.js";
import { normalizeConfiguredMcpServers } from "../config/mcp-config-normalize.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { OAUTH_PAGE_CSP } from "../infra/oauth-page-csp.js";
import { renderOAuthPage } from "../shared/oauth-page.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import {
  renderMcpOAuthReturnPage,
  type McpOAuthReturnOutcome,
  type McpOAuthReturnPage,
} from "./mcp-oauth-return-page.js";

const MCP_OAUTH_CALLBACK_PATH = "/oauth/mcp/callback";
const MCP_OAUTH_CALLBACK_MAX_URL_BYTES = 8 * 1024;
const CONNECTED_HTML = renderOAuthPage({
  title: "Account connected",
  heading: "You're connected.",
  message: "Return to the chat.",
});
const RETRY_HTML = renderOAuthPage({
  title: "Sign-in incomplete",
  heading: "Sign-in wasn't completed.",
  message: "Ask the bot to connect again.",
});
const EXPIRED_HTML = renderOAuthPage({
  title: "Sign-in link expired",
  heading: "This sign-in link expired or was already used.",
  message: "Ask the bot to connect again.",
});

type CallbackLog = Pick<Console, "warn">;

const OAUTH_FAILURE_CODES = new Set([
  "invalid_grant",
  "invalid_client",
  "invalid_request",
  "unauthorized_client",
  "access_denied",
  "server_error",
  "temporarily_unavailable",
]);
const NETWORK_FAILURE_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_SSL_WRONG_VERSION_NUMBER",
]);

function callbackFailureReason(error: unknown): string {
  for (const candidate of collectErrorGraphCandidates(error, readErrorCauses)) {
    if (candidate instanceof OAuthError && OAUTH_FAILURE_CODES.has(candidate.errorCode)) {
      return candidate.errorCode;
    }
    const code = extractErrorCode(candidate);
    if (code && NETWORK_FAILURE_CODES.has(code)) {
      return code;
    }
  }
  return "unknown";
}

function respondHtml(res: ServerResponse, status: number, body: string, csp: string): void {
  res.statusCode = status;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Content-Security-Policy", csp);
  res.end(body);
}

function isPerRequesterServer(server: Record<string, unknown>): boolean {
  const oauth = isRecord(server.oauth) ? server.oauth : undefined;
  return server.enabled !== false && server.auth === "oauth" && oauth?.identity === "per-requester";
}

/** Completes one requester MCP OAuth redirect using durable state correlation. */
export async function handleMcpOAuthCallback(
  req: IncomingMessage,
  res: ServerResponse,
  params: { config: OpenClawConfig; log: CallbackLog; returnPage?: McpOAuthReturnPage },
): Promise<boolean> {
  if (req.method !== "GET") {
    return false;
  }
  const rawUrl = req.url ?? "/";
  const url = new URL(rawUrl, "http://localhost");
  if (url.pathname !== MCP_OAUTH_CALLBACK_PATH) {
    return false;
  }
  const respond = (status: number, legacyBody: string, outcome: McpOAuthReturnOutcome) => {
    respondHtml(
      res,
      status,
      params.returnPage
        ? renderMcpOAuthReturnPage(params.returnPage, outcome, req.headers["accept-language"])
        : legacyBody,
      params.returnPage ? params.returnPage.csp : OAUTH_PAGE_CSP,
    );
  };
  const configuredServers = Object.entries(
    normalizeConfiguredMcpServers(params.config.mcp?.servers),
  )
    .toSorted(([left], [right]) => left.localeCompare(right))
    .flatMap(([serverName, rawServer]) => {
      if (!isPerRequesterServer(rawServer)) {
        return [];
      }
      const resolved = resolveMcpTransportConfig(serverName, rawServer, { logWarnings: false });
      return resolved?.kind === "http" && resolved.auth === "oauth"
        ? [{ serverName, resolved }]
        : [];
    });
  if (configuredServers.length === 0) {
    return false;
  }
  if (Buffer.byteLength(rawUrl, "utf8") > MCP_OAUTH_CALLBACK_MAX_URL_BYTES) {
    respond(400, RETRY_HTML, "error");
    return true;
  }

  const state = url.searchParams.get("state")?.trim();
  const context = captureOpenClawStateWorkerContext();
  const storeKey = state ? await readMcpOAuthPendingAuthorization(state, context) : undefined;
  const pending = storeKey ? await readMcpOAuthStore(storeKey, context) : undefined;
  if (
    !storeKey ||
    !state ||
    (URL.parse(pending?.lastAuthorizationUrl ?? "")
      ?.searchParams.get("state")
      ?.trim() || undefined) !== state
  ) {
    respond(404, EXPIRED_HTML, "unknown");
    return true;
  }

  const configuredServer = configuredServers.find(({ serverName, resolved }) =>
    storeKey.startsWith(requesterMcpOAuthStoreKeyPrefix(serverName, resolved.url)),
  );
  if (!configuredServer) {
    respond(404, EXPIRED_HTML, "unknown");
    return true;
  }
  if (url.searchParams.has("error")) {
    respond(
      400,
      RETRY_HTML,
      url.searchParams.get("error") === "access_denied" ? "denied" : "error",
    );
    return true;
  }
  const code = url.searchParams.get("code")?.trim();
  if (!code) {
    respond(400, RETRY_HTML, "error");
    return true;
  }

  try {
    const result = await completeOAuthCallback(
      {
        storeKey,
        principal: "requester",
        serverName: configuredServer.serverName,
        serverUrl: configuredServer.resolved.url,
      },
      configuredServer.resolved,
      { code, state },
      undefined,
      context,
    );
    if (result === "expired") {
      // The state may have been consumed by a successful concurrent callback.
      // The completion owner cannot certify expiry without a connection.
      respond(404, EXPIRED_HTML, "unknown");
      return true;
    }
    respond(200, CONNECTED_HTML, "connected");
  } catch (error) {
    // Provider errors can contain callback parameters and credentials.
    params.log.warn(
      `MCP OAuth callback failed for ${configuredServer.serverName}: ${callbackFailureReason(error)}.`,
    );
    respond(400, RETRY_HTML, "error");
  }
  return true;
}
