import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { oauthErrorHtml, oauthSuccessHtml, renderOAuthPage } from "../shared/oauth-page.js";
import {
  renderMcpOAuthReturnPage,
  resolveMcpOAuthReturnPage,
  type McpOAuthReturnOutcome,
} from "./mcp-oauth-return-page.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const BASE_URL = "https://assistant.example.com/chat";
function theme() {
  return {
    schemaVersion: 1,
    bar: {
      background: "#242424",
      label: [{ text: "Example", color: "#fefefe" }],
      stripes: { color: "#eeeeee" },
    },
    button: { background: "#353535", color: "#fdfdfd" },
  };
}
function writeTheme(value: unknown = theme()): string {
  const file = path.join(tempDirs.make("oauth-return-"), "theme.json");
  writeFileSync(file, JSON.stringify(value));
  return file;
}
function loadPage(file = writeTheme(), url: string | undefined = BASE_URL) {
  return resolveMcpOAuthReturnPage(
    {
      OPENCLAW_MCP_OAUTH_RETURN_THEME_FILE: file,
      OPENCLAW_MCP_OAUTH_RETURN_URL: url,
    },
    { warn: vi.fn() },
  )!;
}
function expectNeutral(file: string) {
  const warn = vi.fn();
  const page = resolveMcpOAuthReturnPage(
    {
      OPENCLAW_MCP_OAUTH_RETURN_THEME_FILE: file,
      OPENCLAW_MCP_OAUTH_RETURN_URL: BASE_URL,
    },
    { warn },
  );
  const html = renderMcpOAuthReturnPage(page!, "connected", "de");
  expect(html).toContain("Konto ist verbunden");
  expect(html).toContain(`href="${BASE_URL}"`);
  expect(html).not.toContain("<header");
  expect(warn.mock.calls).toEqual([
    ["Invalid OPENCLAW_MCP_OAUTH_RETURN_THEME_FILE; using neutral return page."],
  ]);
}

const cases: {
  outcome: McpOAuthReturnOutcome;
  path: string;
  de: [string, string, string];
  en: [string, string, string];
}[] = [
  {
    outcome: "connected",
    path: "",
    de: ["Konto ist verbunden", "Du kannst jetzt im Gespräch weitermachen.", "Zurück ins Gespräch"],
    en: [
      "Account connected",
      "You can now continue in the conversation.",
      "Back to the conversation",
    ],
  },
  {
    outcome: "denied",
    path: "/settings/connectors",
    de: [
      "Nichts verbunden",
      "Du hast die Freigabe abgelehnt. Es wurde nichts verbunden.",
      "Erneut verbinden",
    ],
    en: ["Nothing connected", "You declined access. Nothing was connected.", "Connect again"],
  },
  {
    outcome: "expired",
    path: "/settings/connectors",
    de: [
      "Anfrage abgelaufen",
      "Die Anfrage ist abgelaufen. Bitte starte die Verbindung neu.",
      "Neu starten",
    ],
    en: ["Request expired", "The request has expired. Please start again.", "Start again"],
  },
  {
    outcome: "unknown",
    path: "/settings/connectors",
    de: [
      "Verbindung prüfen",
      "Die Verbindung konnte nicht bestätigt werden. Bitte prüfe den Verbindungsstatus.",
      "Verbindungsstatus prüfen",
    ],
    en: [
      "Check connection",
      "The connection could not be confirmed. Please check the connection status.",
      "Check connection status",
    ],
  },
  {
    outcome: "error",
    path: "/settings/connectors",
    de: [
      "Das hat nicht geklappt",
      "Das hat gerade nicht geklappt. Bitte prüfe den Verbindungsstatus oder versuche es später noch einmal.",
      "Verbindungsstatus prüfen",
    ],
    en: [
      "That did not work",
      "That did not work. Please check the connection status or try again later.",
      "Check connection status",
    ],
  },
];

// Captured before adding the callback renderer: shared consumers keep the exact
// template, mascot, escaping, and stylesheet bytes.
it("preserves every existing shared OAuth page byte", () => {
  const pages = [
    renderOAuthPage({
      title: "Account connected",
      heading: "You're connected.",
      message: "Return to the chat.",
    }),
    oauthSuccessHtml("Connected."),
    oauthErrorHtml("Retry.", "Safe details"),
  ];
  expect(pages.map((html) => createHash("sha256").update(html).digest("hex"))).toEqual([
    "12612fe8fcc658cc1cfa6f07c16fc79599c620fbe20441496bc7de8e73065a4a",
    "692ff7955637519be739d19700c1ff73c26d62af6e2e37564ee1cb12f6c83b4e",
    "948786420c681d18bc03d65d1d5c4d43088b2dc9fb4bde9ab86d2b484832ea66",
  ]);
});

describe.each(["theme", "neutral"] as const)("%s return page", (appearance) => {
  for (const language of ["de", "en"] as const) {
    it.each(cases)(`renders the ${language} $outcome copy and fixed destination`, (testCase) => {
      const page = loadPage(appearance === "theme" ? writeTheme() : writeTheme(null));
      const html = renderMcpOAuthReturnPage(page, testCase.outcome, language);
      const [heading, message, button] = testCase[language];
      expect(html).toContain(`<html lang="${language}">`);
      expect(html).toContain(`<h1>${heading}</h1>`);
      expect(html).toContain(message);
      expect(html).toContain(button);
      expect(html).toContain(`href="${BASE_URL}${testCase.path}"`);
      expect(html).not.toMatch(/<(?:img|svg|script|link)\b/i);
      if (appearance === "neutral") {
        expect(html).not.toContain("<header");
      } else {
        expect(html).toContain(">Example</span>");
        expect(html.match(/<i><\/i>/g)).toHaveLength(3);
      }
      const styles = html.match(/<style>([\s\S]*?)<\/style>/)?.[1];
      const hash = createHash("sha256").update(styles!).digest("base64");
      expect(page.csp).toBe(
        `default-src 'none'; style-src 'sha256-${hash}'; frame-ancestors 'none'`,
      );
    });
  }
});

it.each([
  [undefined, "en"],
  ["fr,es;q=0.9", "en"],
  ["de-AT,en;q=0.8", "de"],
  ["de;q=0,en;q=0.3", "en"],
  ["de;q=0", "en"],
  ["de;q=0.4,en;q=0.9", "en"],
  ["en;q=0.4,de;q=0.9", "de"],
  ["en,de", "en"],
  ["de,en", "de"],
  ["de;q=2,en;q=0.3", "en"],
  ["de;q=invalid,en", "en"],
  ["de;q=0.9;unexpected=1,en", "en"],
] as const)("negotiates only supported non-excluded languages from %s", (header, expected) => {
  const html = renderMcpOAuthReturnPage(loadPage(), "connected", header);
  expect(html).toContain(`<html lang="${expected}">`);
});

describe("return-page startup environment", () => {
  it("leaves presentation unconfigured when the theme file is absent or empty", () => {
    const warn = vi.fn();
    for (const env of [
      {},
      { OPENCLAW_MCP_OAUTH_RETURN_THEME_FILE: "" },
      {
        OPENCLAW_MCP_OAUTH_RETURN_URL: BASE_URL,
      },
    ]) {
      expect(resolveMcpOAuthReturnPage(env, { warn })).toBeUndefined();
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it("captures the file, styles, CSP and URL until the next startup", () => {
    const file = writeTheme();
    const env = {
      OPENCLAW_MCP_OAUTH_RETURN_THEME_FILE: file,
      OPENCLAW_MCP_OAUTH_RETURN_URL: BASE_URL,
    };
    const page = resolveMcpOAuthReturnPage(env, { warn: vi.fn() })!;
    const before = renderMcpOAuthReturnPage(page, "connected");
    writeFileSync(file, "invalid replacement");
    env.OPENCLAW_MCP_OAUTH_RETURN_THEME_FILE = "missing.json";
    env.OPENCLAW_MCP_OAUTH_RETURN_URL = "https://other.example.com";
    expect(renderMcpOAuthReturnPage(page, "connected")).toBe(before);
    expectNeutral(file);
  });

  it("accepts one to four escaped label segments and keeps text out of styles", () => {
    const value = theme();
    delete (value.bar as { stripes?: unknown }).stripes;
    value.bar.label = ["<Example & 'test'>", "b".repeat(40), "c", "d"].map((text) => ({
      text,
      color: "#fefefe",
    }));
    const page = loadPage(writeTheme(value));
    const html = renderMcpOAuthReturnPage(page, "connected");
    expect(html).toContain("&lt;Example &amp; &#39;test&#39;&gt;");
    expect(html).not.toContain("<i>");
    expect(page.styles).not.toContain("Example");
    expect(page.styles).not.toContain("b".repeat(40));
    expect(html.match(/class="label-/g)).toHaveLength(4);
  });

  it("accepts exactly 4096 bytes and counts label characters as Unicode code points", () => {
    const value = theme();
    value.bar.label[0]!.text = "\u{1d400}".repeat(40);
    const content = JSON.stringify(value);
    const file = writeTheme();
    writeFileSync(file, content + " ".repeat(4096 - Buffer.byteLength(content)));
    const warn = vi.fn();
    const page = resolveMcpOAuthReturnPage(
      { OPENCLAW_MCP_OAUTH_RETURN_THEME_FILE: file },
      { warn },
    )!;
    expect(renderMcpOAuthReturnPage(page, "connected")).toContain(value.bar.label[0]!.text);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["root type", null],
    ["version", { ...theme(), schemaVersion: 2 }],
    ["missing button", { schemaVersion: 1, bar: theme().bar }],
    ["unknown root field", { ...theme(), extra: true }],
    ["unknown bar field", { ...theme(), bar: { ...theme().bar, extra: true } }],
    [
      "unknown label field",
      { ...theme(), bar: { ...theme().bar, label: [{ ...theme().bar.label[0], extra: true }] } },
    ],
    [
      "unknown stripes field",
      { ...theme(), bar: { ...theme().bar, stripes: { color: "#eeeeee", extra: true } } },
    ],
    ["unknown button field", { ...theme(), button: { ...theme().button, extra: true } }],
    ["empty labels", { ...theme(), bar: { ...theme().bar, label: [] } }],
    [
      "too many labels",
      { ...theme(), bar: { ...theme().bar, label: Array(5).fill(theme().bar.label[0]) } },
    ],
    ...[
      "",
      "x".repeat(41),
      "Example\n",
      "Example\u007f",
      "Example\u0085",
      "Example\u202e",
      "Example\u2066",
      "Example\u200e",
      "Example\u2028",
    ].map((text) => [
      `invalid label ${JSON.stringify(text)}`,
      { ...theme(), bar: { ...theme().bar, label: [{ text, color: "#fefefe" }] } },
    ]),
    ...["red", "#fff", "#ffffffff", "#gggggg", "#ffffff;}", "#353535\n"].map((background) => [
      `invalid color ${JSON.stringify(background)}`,
      { ...theme(), button: { ...theme().button, background } },
    ]),
    [
      "bar contrast below 4.5",
      { ...theme(), bar: { ...theme().bar, label: [{ text: "Example", color: "#242424" }] } },
    ],
    [
      "later label contrast",
      {
        ...theme(),
        bar: {
          ...theme().bar,
          label: [...theme().bar.label, { text: "Example", color: "#242424" }],
        },
      },
    ],
    [
      "button contrast below 4.5",
      { ...theme(), button: { background: "#ffffff", color: "#777777" } },
    ],
  ])("falls back with the same sanitized warning for %s", (_name, value) => {
    expectNeutral(writeTheme(value));
  });

  it.each([
    ["invalid JSON", "{private contents"],
    ["oversized file", " ".repeat(4097)],
    ["invalid UTF-8", Buffer.from([0xff])],
  ])("falls back for %s", (_name, content) => {
    const file = writeTheme();
    writeFileSync(file, content);
    expectNeutral(file);
  });

  it("falls back for a missing file", () => {
    expectNeutral(path.join(tempDirs.make("oauth-return-"), "absent.json"));
  });
  it("falls back for a directory", () => {
    const directory = path.join(tempDirs.make("oauth-return-"), "directory");
    mkdirSync(directory);
    expectNeutral(directory);
  });
  it.skipIf(process.platform === "win32")("falls back for a symbolic link", () => {
    const file = writeTheme();
    const link = path.join(path.dirname(file), "link.json");
    symlinkSync(file, link);
    expectNeutral(link);
  });
  it.skipIf(process.platform === "win32")("rejects a FIFO without waiting for a writer", () => {
    const fifo = path.join(tempDirs.make("oauth-return-"), "pipe");
    execFileSync("mkfifo", [fifo], { timeout: 1000 });
    expectNeutral(fifo);
  });

  it.each([
    [
      "https://assistant.example.com",
      "https://assistant.example.com/",
      "https://assistant.example.com/settings/connectors",
    ],
    [
      "https://assistant.example.com/",
      "https://assistant.example.com/",
      "https://assistant.example.com/settings/connectors",
    ],
    [BASE_URL, BASE_URL, `${BASE_URL}/settings/connectors`],
    [`${BASE_URL}/`, BASE_URL, `${BASE_URL}/settings/connectors`],
    [
      "https://assistant.example.com:8443/chat",
      "https://assistant.example.com:8443/chat",
      "https://assistant.example.com:8443/chat/settings/connectors",
    ],
    [
      `${BASE_URL}/AZaz09._~-/next/`,
      `${BASE_URL}/AZaz09._~-/next`,
      `${BASE_URL}/AZaz09._~-/next/settings/connectors`,
    ],
    [
      BASE_URL + "x".repeat(512 - BASE_URL.length),
      BASE_URL + "x".repeat(512 - BASE_URL.length),
      BASE_URL + "x".repeat(512 - BASE_URL.length) + "/settings/connectors",
    ],
  ])("preserves the base path in return destinations for %s", (url, connected, other) => {
    const warn = vi.fn();
    const page = resolveMcpOAuthReturnPage(
      {
        OPENCLAW_MCP_OAUTH_RETURN_THEME_FILE: writeTheme(),
        OPENCLAW_MCP_OAUTH_RETURN_URL: url,
      },
      { warn },
    )!;
    for (const { outcome } of cases) {
      expect(renderMcpOAuthReturnPage(page, outcome)).toContain(
        `href="${outcome === "connected" ? connected : other}"`,
      );
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    "",
    "http://assistant.example.com/chat",
    "javascript:alert(1)",
    "https://user:password@assistant.example.com/chat",
    "https://@assistant.example.com/chat",
    "https://:@assistant.example.com/chat",
    `${BASE_URL}/.`,
    `${BASE_URL}/..`,
    `${BASE_URL}/./next`,
    `${BASE_URL}/../next`,
    "https://assistant.example.com/./chat",
    "https://assistant.example.com/../chat",
    "https://assistant.example.com//chat",
    `${BASE_URL}//next`,
    `${BASE_URL}//`,
    `${BASE_URL}?query=private`,
    `${BASE_URL}#fragment`,
    `${BASE_URL}?`,
    `${BASE_URL}#`,
    `${BASE_URL}\\path`,
    "https://assistant.example.com\\chat",
    `${BASE_URL}/%61`,
    `${BASE_URL}/%2e%2e`,
    "https://%61ssistant.example.com/chat",
    `${BASE_URL}/<script>`,
    `${BASE_URL}/a:b`,
    `${BASE_URL}/ä`,
    `${BASE_URL}\n`,
    `${BASE_URL}\t`,
    `${BASE_URL}/next\n`,
    `${BASE_URL}/next\0`,
    BASE_URL + "x".repeat(513 - BASE_URL.length),
    "https://assistant.example.com:invalid/chat",
    "https:///chat",
    "not-a-url",
  ])("rejects unsafe URLs without reflecting their values: %s", (url) => {
    const warn = vi.fn();
    const page = resolveMcpOAuthReturnPage(
      {
        OPENCLAW_MCP_OAUTH_RETURN_THEME_FILE: writeTheme(),
        OPENCLAW_MCP_OAUTH_RETURN_URL: url,
      },
      { warn },
    );
    expect(renderMcpOAuthReturnPage(page!, "connected")).toContain("Example");
    expect(page?.url).toBeUndefined();
    expect(warn.mock.calls).toEqual([
      ["Invalid OPENCLAW_MCP_OAUTH_RETURN_URL; return button disabled."],
    ]);
    for (const { outcome } of cases) {
      expect(renderMcpOAuthReturnPage(page!, outcome)).not.toContain("<a ");
    }
  });

  it("omits navigation when no URL is configured", () => {
    const page = resolveMcpOAuthReturnPage(
      { OPENCLAW_MCP_OAUTH_RETURN_THEME_FILE: writeTheme() },
      { warn: vi.fn() },
    )!;
    expect(page.url).toBeUndefined();
    expect(renderMcpOAuthReturnPage(page, "connected", "en")).not.toContain("<a ");
  });
});
