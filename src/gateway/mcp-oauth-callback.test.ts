import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import {
  AccessDeniedError,
  CustomOAuthError,
  InvalidClientError,
  InvalidGrantError,
  InvalidRequestError,
  ServerError,
  TemporarilyUnavailableError,
  UnauthorizedClientError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { requesterMcpOAuthStoreKeyPrefix } from "../agents/mcp-oauth-identity.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { OAUTH_PAGE_CSP } from "../infra/oauth-page-csp.js";
import { renderOAuthPage } from "../shared/oauth-page.js";
import { resolveMcpOAuthReturnPage, type McpOAuthReturnPage } from "./mcp-oauth-return-page.js";

const mocks = vi.hoisted(() => ({
  complete: vi.fn(),
  readPending: vi.fn(),
  readStore: vi.fn(),
  context: { admission: { databasePath: "/synthetic/mcp/state.sqlite" } },
}));

vi.mock("../agents/mcp-oauth.js", () => ({
  completeOAuthCallback: mocks.complete,
}));
vi.mock("../agents/mcp-oauth-store.js", () => ({
  readMcpOAuthPendingAuthorization: mocks.readPending,
  readMcpOAuthStore: mocks.readStore,
}));
vi.mock("../state/openclaw-state-worker-context.js", () => ({
  captureOpenClawStateWorkerContext: () => mocks.context,
}));

import { handleMcpOAuthCallback } from "./mcp-oauth-callback.js";

function createRequest(options: {
  path: string;
  method?: string;
  headers: Record<string, string>;
}): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.url = options.path;
  req.method = options.method ?? "GET";
  req.headers = options.headers;
  return req;
}

function createResponse() {
  const res = new ServerResponse(new IncomingMessage(new Socket()));
  let body = "";
  const setHeader = vi.spyOn(res, "setHeader");
  const end = vi.spyOn(res, "end").mockImplementation((chunk?: unknown) => {
    body = typeof chunk === "string" ? chunk : "";
    return res;
  });
  return { res, setHeader, end, getBody: () => body };
}

const SERVER_URL = "https://calendar.example.com/mcp";
const STORE_KEY = `${requesterMcpOAuthStoreKeyPrefix("calendar", SERVER_URL)}fedcba9876543210`;
const AUTHORIZATION_URL =
  "https://accounts.example.com/authorize?state=state-1234567890&client_id=openclaw";

function callbackConfig(serverName = "calendar"): OpenClawConfig {
  return {
    mcp: {
      servers: {
        [serverName]: {
          url: SERVER_URL,
          transport: "streamable-http",
          auth: "oauth",
          oauth: { identity: "per-requester" },
        },
      },
    },
  };
}

function pendingStore() {
  return {
    codeVerifier: "verifier",
    lastAuthorizationUrl: AUTHORIZATION_URL,
    redirectUrl: "https://gateway.example.com/oauth/mcp/callback",
  };
}

async function dispatch(
  path: string,
  options?: {
    config?: OpenClawConfig;
    method?: string;
    returnPage?: McpOAuthReturnPage;
    language?: string;
  },
): Promise<{
  handled: boolean;
  response: ReturnType<typeof createResponse>;
  warn: ReturnType<typeof vi.fn>;
}> {
  const response = createResponse();
  const warn = vi.fn();
  const handled = await handleMcpOAuthCallback(
    createRequest({
      path,
      method: options?.method,
      headers: { "accept-language": options?.language ?? "en" },
    }),
    response.res,
    { config: options?.config ?? callbackConfig(), log: { warn }, returnPage: options?.returnPage },
  );
  return { handled, response, warn };
}

beforeEach(() => {
  mocks.complete.mockReset().mockResolvedValue("authorized");
  mocks.readPending.mockReset().mockResolvedValue(STORE_KEY);
  mocks.readStore.mockReset().mockResolvedValue(pendingStore());
});

describe("Gateway MCP OAuth callback", () => {
  it("completes the requester row selected by exact OAuth state", async () => {
    const result = await dispatch(
      "/oauth/mcp/callback?code=authorization-code&state=state-1234567890",
    );

    expect(result.handled).toBe(true);
    expect(result.response.res.statusCode).toBe(200);
    expect(result.response.getBody()).toContain("You&#39;re connected.");
    expect(result.response.setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
    expect(mocks.readPending).toHaveBeenCalledWith("state-1234567890", mocks.context);
    expect(mocks.readStore).toHaveBeenCalledWith(STORE_KEY, mocks.context);
    expect(mocks.complete).toHaveBeenCalledWith(
      {
        storeKey: STORE_KEY,
        principal: "requester",
        serverName: "calendar",
        serverUrl: SERVER_URL,
      },
      expect.objectContaining({ kind: "http", url: SERVER_URL }),
      { code: "authorization-code", state: "state-1234567890" },
      undefined,
      mocks.context,
    );
  });

  it("rejects a callback whose state was consumed concurrently", async () => {
    mocks.complete.mockResolvedValue("expired");

    const result = await dispatch(
      "/oauth/mcp/callback?code=authorization-code&state=state-1234567890",
    );

    expect(result.response.res.statusCode).toBe(404);
    expect(result.response.getBody()).toContain("expired or was already used");
  });

  it("rejects unknown and replayed states with the same generic page", async () => {
    mocks.readPending.mockResolvedValue(undefined);

    const unknown = await dispatch(
      "/oauth/mcp/callback?code=authorization-code&state=unknown-state",
    );
    const replay = await dispatch(
      "/oauth/mcp/callback?code=authorization-code&state=state-1234567890",
    );

    for (const result of [unknown, replay]) {
      expect(result.handled).toBe(true);
      expect(result.response.res.statusCode).toBe(404);
      expect(result.response.getBody()).toContain("expired or was already used");
    }
    expect(mocks.readStore).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("rejects correlation when the OAuth store no longer owns the state", async () => {
    mocks.readStore.mockResolvedValue({
      ...pendingStore(),
      lastAuthorizationUrl: "https://accounts.example.com/authorize?state=replaced-state",
    });

    const result = await dispatch(
      "/oauth/mcp/callback?code=authorization-code&state=state-1234567890",
    );

    expect(result.response.res.statusCode).toBe(404);
    expect(result.response.getBody()).toContain("expired or was already used");
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("renders the retry path for provider errors without exchanging a code", async () => {
    const result = await dispatch(
      "/oauth/mcp/callback?error=access_denied&error_description=nope&state=state-1234567890",
    );

    expect(result.response.res.statusCode).toBe(400);
    expect(result.response.getBody()).toContain("Ask the bot to connect again.");
    expect(result.response.getBody()).not.toContain("nope");
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("fails generically when the configured server no longer owns the row", async () => {
    const result = await dispatch(
      "/oauth/mcp/callback?code=authorization-code&state=state-1234567890",
      { config: callbackConfig("renamed") },
    );

    expect(result.response.res.statusCode).toBe(404);
    expect(result.response.getBody()).toContain("expired or was already used");
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("does not expose authorization-code exchange failures", async () => {
    mocks.complete.mockRejectedValue(new Error("invalid_grant for secret-code"));

    const result = await dispatch("/oauth/mcp/callback?code=wrong-code&state=state-1234567890");

    expect(result.response.res.statusCode).toBe(400);
    expect(result.response.getBody()).toContain("Ask the bot to connect again.");
    expect(result.response.getBody()).not.toContain("invalid_grant");
    expect(result.response.getBody()).not.toContain("wrong-code");
    expect(result.warn).toHaveBeenCalledOnce();
  });

  it.each([
    [InvalidGrantError, "invalid_grant"],
    [InvalidClientError, "invalid_client"],
    [InvalidRequestError, "invalid_request"],
    [UnauthorizedClientError, "unauthorized_client"],
    [AccessDeniedError, "access_denied"],
    [ServerError, "server_error"],
    [TemporarilyUnavailableError, "temporarily_unavailable"],
  ] as const)("logs the configured server and OAuth reason %s", async (ErrorClass, reason) => {
    mocks.complete.mockRejectedValue(
      new Error("exchange failed", { cause: new ErrorClass("provider failure") }),
    );

    const result = await dispatch("/oauth/mcp/callback?code=wrong-code&state=state-1234567890");

    expect(result.response.res.statusCode).toBe(400);
    expect(result.warn.mock.calls).toEqual([
      [`MCP OAuth callback failed for calendar: ${reason}.`],
    ]);
  });

  it.each([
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
  ])("logs the network reason %s from a nested cause", async (code) => {
    const cause = Object.assign(new Error("connection failed"), { code });
    mocks.complete.mockRejectedValue(new TypeError("fetch failed", { cause }));

    const result = await dispatch("/oauth/mcp/callback?code=wrong-code&state=state-1234567890");

    expect(result.warn.mock.calls).toEqual([[`MCP OAuth callback failed for calendar: ${code}.`]]);
  });

  it.each([
    new Error("invalid_grant ETIMEDOUT"),
    new CustomOAuthError("private-provider-code", "private description"),
    Object.assign(new Error("private message"), { code: "PRIVATE_NETWORK_CODE" }),
    { errorCode: "invalid_grant", message: "not an SDK OAuth error" },
    "invalid_grant",
  ])("uses unknown for unrecognized failures without guessing from text (%#)", async (error) => {
    mocks.complete.mockRejectedValue(error);

    const result = await dispatch("/oauth/mcp/callback?code=wrong-code&state=state-1234567890");

    expect(result.warn.mock.calls).toEqual([["MCP OAuth callback failed for calendar: unknown."]]);
  });

  it("logs no callback parameters, secrets, or provider descriptions", async () => {
    const serverName = "team-calendar";
    const sensitive = "code=private-code state=private-state secret=private-secret";
    const providerError = Object.assign(new InvalidGrantError(sensitive, sensitive), {
      cause: new Error(sensitive),
      error_description: sensitive,
    });
    mocks.complete.mockRejectedValue(new Error(sensitive, { cause: providerError }));
    mocks.readPending.mockResolvedValue(
      `${requesterMcpOAuthStoreKeyPrefix(serverName, SERVER_URL)}fedcba9876543210`,
    );
    mocks.readStore.mockResolvedValue({
      ...pendingStore(),
      lastAuthorizationUrl: "https://accounts.example.com/authorize?state=private-state",
    });

    const result = await dispatch(
      "/oauth/mcp/callback?code=private-code&state=private-state&error_description=private-secret",
      { config: callbackConfig(serverName) },
    );

    expect(result.warn.mock.calls).toEqual([
      ["MCP OAuth callback failed for team-calendar: invalid_grant."],
    ]);
    expect(JSON.stringify(result.warn.mock.calls)).not.toMatch(
      /private-code|private-state|private-secret/,
    );
  });

  it("terminates classification for cyclic causes", async () => {
    const error = new Error("private cyclic failure");
    error.cause = error;
    mocks.complete.mockRejectedValue(error);

    const result = await dispatch("/oauth/mcp/callback?code=wrong-code&state=state-1234567890");

    expect(result.warn.mock.calls).toEqual([["MCP OAuth callback failed for calendar: unknown."]]);
  });

  it("leaves other methods and paths unclaimed", async () => {
    const wrongMethod = await dispatch(
      "/oauth/mcp/callback?code=authorization-code&state=state-1234567890",
      { method: "POST" },
    );
    const wrongPath = await dispatch("/oauth/other?code=authorization-code&state=state-1234567890");

    expect(wrongMethod.handled).toBe(false);
    expect(wrongPath.handled).toBe(false);
    expect(mocks.readPending).not.toHaveBeenCalled();
  });

  it("bounds the callback query before reading durable state", async () => {
    const result = await dispatch(
      `/oauth/mcp/callback?code=${"x".repeat(8 * 1024)}&state=state-1234567890`,
    );

    expect(result.handled).toBe(true);
    expect(result.response.res.statusCode).toBe(400);
    expect(mocks.readPending).not.toHaveBeenCalled();
    expect(mocks.readStore).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
  });
});

describe("Gateway MCP OAuth return presentation", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterAll);
  const file = join(tempDirs.make("oauth-callback-"), "theme.json");
  writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 1,
      bar: { background: "#242424", label: [{ text: "Example", color: "#fefefe" }] },
      button: { background: "#353535", color: "#fdfdfd" },
    }),
  );
  const returnPage = resolveMcpOAuthReturnPage(
    {
      OPENCLAW_MCP_OAUTH_RETURN_THEME_FILE: file,
      OPENCLAW_MCP_OAUTH_RETURN_URL: "https://assistant.example.com/chat",
    },
    { warn: vi.fn() },
  )!;
  const callback = "/oauth/mcp/callback?code=authorization-code&state=state-1234567890";

  it("keeps the unconfigured callback body and CSP byte-for-byte unchanged", async () => {
    const result = await dispatch(callback, { language: "de" });
    expect(result.response.getBody()).toBe(
      renderOAuthPage({
        title: "Account connected",
        heading: "You're connected.",
        message: "Return to the chat.",
      }),
    );
    expect(result.response.setHeader).toHaveBeenCalledWith(
      "Content-Security-Policy",
      OAUTH_PAGE_CSP,
    );
  });

  it("returns the selected localized page after the same successful exchange", async () => {
    const result = await dispatch(callback, { returnPage, language: "de-AT,en;q=0.8" });
    expect(result.response.res.statusCode).toBe(200);
    expect(result.response.getBody()).toContain("Konto ist verbunden");
    expect(result.response.getBody()).toContain('href="https://assistant.example.com/chat"');
    expect(result.response.setHeader).toHaveBeenCalledWith(
      "Content-Security-Policy",
      `default-src 'none'; style-src 'sha256-${createHash("sha256")
        .update(result.response.getBody().match(/<style>([\s\S]*?)<\/style>/)![1]!)
        .digest("base64")}'; frame-ancestors 'none'`,
    );
    expect(mocks.complete).toHaveBeenCalledOnce();
  });

  it("only describes a refusal for a correlated access_denied callback", async () => {
    const path = "/oauth/mcp/callback?error=access_denied&state=state-1234567890";
    const known = await dispatch(path, { returnPage, language: "de" });
    expect(known.response.res.statusCode).toBe(400);
    expect(known.response.getBody()).toContain("Nichts verbunden");
    expect(known.response.getBody()).toContain("Du hast die Freigabe abgelehnt.");
    expect(known.response.getBody()).toContain(
      'href="https://assistant.example.com/chat/settings/connectors"',
    );
    mocks.readPending.mockResolvedValue(undefined);
    const unknown = await dispatch(path, { returnPage, language: "de" });
    expect(unknown.response.res.statusCode).toBe(404);
    expect(unknown.response.getBody()).toContain("Verbindung prüfen");
    expect(unknown.response.getBody()).not.toContain("Nichts verbunden");
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("does not claim expiration or no connection for consumed and replayed state", async () => {
    mocks.complete.mockResolvedValue("expired");
    const concurrent = await dispatch(callback, { returnPage, language: "de" });
    mocks.readPending.mockResolvedValue(undefined);
    const replay = await dispatch(callback, { returnPage, language: "de" });
    for (const result of [concurrent, replay]) {
      expect(result.response.res.statusCode).toBe(404);
      expect(result.response.getBody()).toContain("Verbindung prüfen");
      expect(result.response.getBody()).not.toContain("Anfrage abgelaufen");
      expect(result.response.getBody()).not.toContain("Nichts verbunden");
    }
  });

  it.each(["provider-error", "missing-code", "exchange-error"] as const)(
    "uses the generic failure page for %s without changing status",
    async (failure) => {
      if (failure === "exchange-error") {
        mocks.complete.mockRejectedValue(new Error("untrusted provider response"));
      }
      const path =
        failure === "provider-error"
          ? "/oauth/mcp/callback?error=server_error&state=state-1234567890"
          : failure === "missing-code"
            ? "/oauth/mcp/callback?state=state-1234567890"
            : callback;
      const result = await dispatch(path, { returnPage });
      expect(result.response.res.statusCode).toBe(400);
      expect(result.response.getBody()).toContain("That did not work");
      expect(result.response.getBody()).toContain("Check connection status");
      expect(result.response.getBody()).not.toContain("untrusted provider response");
    },
  );

  it.each([undefined, returnPage])(
    "never reflects HTML callback values into the response or diagnostics (%j)",
    async (presentation) => {
      const injection = '<img src=x onerror="alert(1)">';
      const encoded = encodeURIComponent(injection);
      const check = (result: Awaited<ReturnType<typeof dispatch>>) => {
        const output = JSON.stringify({
          body: result.response.getBody(),
          headers: result.response.setHeader.mock.calls,
          warnings: result.warn.mock.calls,
        });
        expect(output).not.toContain("onerror");
        expect(output).not.toContain(encoded);
        expect(output).not.toContain("alert(1)");
      };
      check(
        await dispatch(
          `/oauth/mcp/callback?error=${encoded}&error_description=${encoded}&state=state-1234567890`,
          { returnPage: presentation },
        ),
      );
      check(
        await dispatch(`/oauth/mcp/callback?code=${encoded}&state=${encoded}`, {
          returnPage: presentation,
        }),
      );
      mocks.complete.mockRejectedValue(new Error(injection));
      const failed = await dispatch(`/oauth/mcp/callback?code=${encoded}&state=state-1234567890`, {
        returnPage: presentation,
      });
      check(failed);
      expect(failed.warn).toHaveBeenCalledOnce();
    },
  );
});
