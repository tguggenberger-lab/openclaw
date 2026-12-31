import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { escapeHtml } from "../shared/html-escape.js";

export type McpOAuthReturnPage = Readonly<{
  styles: string;
  csp: string;
  banner: string;
  url?: string;
}>;
export type McpOAuthReturnOutcome = "connected" | "denied" | "expired" | "unknown" | "error";

const color = z.string().regex(/^#[0-9a-f]{6}$/i);
const themeSchema = z.strictObject({
  schemaVersion: z.literal(1),
  bar: z.strictObject({
    background: color,
    label: z
      .array(
        z.strictObject({
          text: z.string().refine((text) => {
            const length = Array.from(text).length;
            return length >= 1 && length <= 40 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text);
          }),
          color,
        }),
      )
      .min(1)
      .max(4),
    stripes: z.strictObject({ color }).optional(),
  }),
  button: z.strictObject({ background: color, color }),
});
type Theme = z.infer<typeof themeSchema>;
const MAX_THEME_BYTES = 4096;

// This callback has its own presentation and CSP; shared OAuth pages keep their exact bytes.
const STYLES = `
* { box-sizing: border-box; }
body { margin: 0; background: #fff; color: #17212b; font: 1rem/1.6 system-ui, sans-serif; }
header { padding: 18px 24px; font-size: 1.5rem; font-weight: 750; }
.strikes { display: inline-flex; gap: 5px; margin-right: 14px; }
.strikes i { display: block; width: 5px; height: 24px; transform: skew(-20deg); }
.strikes i:nth-child(1) { opacity: .35; }
.strikes i:nth-child(2) { opacity: .65; }
main { max-width: 680px; padding: 24px; margin: auto; overflow-wrap: anywhere; }
h1 { font-size: 1.7rem; line-height: 1.3; }
p { margin-top: 4px; }
.button { display: inline-block; min-height: 44px; min-width: 100px; padding: 10px 20px; font: inherit; border: 2px solid #333333; border-radius: 6px; background: #333333; color: #ffffff; text-decoration: none; }
:focus-visible { outline: 3px solid #17212b; outline-offset: 4px; }
`;

function preparePage(theme?: Theme): McpOAuthReturnPage {
  const styles = theme
    ? `${STYLES}
header { background: ${theme.bar.background}; }
${theme.bar.label.map((part, index) => `.label-${index} { color: ${part.color}; }`).join("\n")}
${theme.bar.stripes ? `.strikes i { background: ${theme.bar.stripes.color}; }` : ""}
.button { border-color: ${theme.button.background}; background: ${theme.button.background}; color: ${theme.button.color}; }
`
    : STYLES;
  const banner = theme
    ? `<header>${theme.bar.stripes ? '<span class="strikes" aria-hidden="true"><i></i><i></i><i></i></span>' : ""}${theme.bar.label.map((part, index) => `<span class="label-${index}">${escapeHtml(part.text)}</span>`).join("")}</header>`
    : "";
  return {
    styles,
    banner,
    csp: `default-src 'none'; style-src 'sha256-${createHash("sha256").update(styles).digest("base64")}'; frame-ancestors 'none'`,
  };
}
const NEUTRAL_PAGE = preparePage();

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
}

function hasContrast(foreground: string, background: string): boolean {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5;
}

function readTheme(file: string): Theme {
  // Nonblocking open prevents special files from holding up startup. Validate the opened
  // descriptor and bound the read as well as the stat, including files that grow mid-read.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  let content: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_THEME_BYTES) {
      throw new Error("Invalid theme file");
    }
    const buffer = Buffer.alloc(MAX_THEME_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (count === 0) {
        break;
      }
      size += count;
    }
    if (size > MAX_THEME_BYTES) {
      throw new Error("Invalid theme file");
    }
    content = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
  } finally {
    closeSync(fd);
  }
  const theme = themeSchema.parse(JSON.parse(content));
  if (
    !theme.bar.label.every((part) => hasContrast(part.color, theme.bar.background)) ||
    !hasContrast(theme.button.color, theme.button.background)
  ) {
    throw new Error("Invalid theme contrast");
  }
  return theme;
}

/** Capture trusted operator settings once for each Gateway start, before lazy route loading. */
export function resolveMcpOAuthReturnPage(
  env: NodeJS.ProcessEnv,
  log: Pick<Console, "warn">,
): McpOAuthReturnPage | undefined {
  const file = env.OPENCLAW_MCP_OAUTH_RETURN_THEME_FILE;
  if (!file) {
    return undefined;
  }
  let page = NEUTRAL_PAGE;
  try {
    page = preparePage(readTheme(file));
  } catch {
    log.warn("Invalid OPENCLAW_MCP_OAUTH_RETURN_THEME_FILE; using neutral return page.");
  }
  const value = env.OPENCLAW_MCP_OAUTH_RETURN_URL;
  if (value === undefined) {
    return Object.freeze(page);
  }
  // Validate the raw path before URL parsing can normalize dot segments away.
  const match =
    value.length <= 512
      ? /^https:\/\/[^@/?#%\\\s<>"']+((?:\/[A-Za-z0-9._~-]+)*)\/?$/.exec(value)
      : null;
  const basePath = match?.[1] ?? "";
  const url = match ? URL.parse(value) : null;
  if (
    match?.[0] !== value ||
    basePath.split("/").some((segment) => segment === "." || segment === "..") ||
    !url ||
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password
  ) {
    log.warn("Invalid OPENCLAW_MCP_OAUTH_RETURN_URL; return button disabled.");
    return Object.freeze(page);
  }
  return Object.freeze({ ...page, url: url.origin + (basePath || "/") });
}

function language(header: string | undefined): "de" | "en" {
  let selected: "de" | "en" = "en";
  let bestQuality = 0;
  for (const range of (header ?? "").toLowerCase().split(",")) {
    const [tag = "", ...parameters] = range.trim().split(";");
    const match = /^(de|en)(?:-[a-z0-9]{1,8})*$/.exec(tag);
    if (!match || parameters.length > 1) {
      continue;
    }
    let quality = 1;
    const parameterText = parameters[0];
    if (parameterText !== undefined) {
      const parameter = /^\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)\s*$/.exec(parameterText);
      if (!parameter) {
        continue;
      }
      quality = Number(parameter[1]);
    }
    if (quality > bestQuality) {
      bestQuality = quality;
      selected = match[1] === "de" ? "de" : "en";
    }
  }
  return selected;
}

const COPY = {
  de: {
    connected: [
      "Konto ist verbunden",
      "Du kannst jetzt im Gespräch weitermachen.",
      "Zurück ins Gespräch",
    ],
    denied: [
      "Nichts verbunden",
      "Du hast die Freigabe abgelehnt. Es wurde nichts verbunden.",
      "Erneut verbinden",
    ],
    expired: [
      "Anfrage abgelaufen",
      "Die Anfrage ist abgelaufen. Bitte starte die Verbindung neu.",
      "Neu starten",
    ],
    unknown: [
      "Verbindung prüfen",
      "Die Verbindung konnte nicht bestätigt werden. Bitte prüfe den Verbindungsstatus.",
      "Verbindungsstatus prüfen",
    ],
    error: [
      "Das hat nicht geklappt",
      "Das hat gerade nicht geklappt. Bitte prüfe den Verbindungsstatus oder versuche es später noch einmal.",
      "Verbindungsstatus prüfen",
    ],
  },
  en: {
    connected: [
      "Account connected",
      "You can now continue in the conversation.",
      "Back to the conversation",
    ],
    denied: ["Nothing connected", "You declined access. Nothing was connected.", "Connect again"],
    expired: ["Request expired", "The request has expired. Please start again.", "Start again"],
    unknown: [
      "Check connection",
      "The connection could not be confirmed. Please check the connection status.",
      "Check connection status",
    ],
    error: [
      "That did not work",
      "That did not work. Please check the connection status or try again later.",
      "Check connection status",
    ],
  },
} as const;

export function renderMcpOAuthReturnPage(
  page: McpOAuthReturnPage,
  outcome: McpOAuthReturnOutcome,
  acceptLanguage?: string,
): string {
  const lang = language(acceptLanguage);
  const [heading, message, button] = COPY[lang][outcome];
  const url =
    outcome === "connected"
      ? page.url
      : page.url && `${page.url.replace(/\/$/, "")}/settings/connectors`;
  const link = url ? `<a class="button" href="${escapeHtml(url)}">${button}</a>` : "";
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${heading}</title><style>${page.styles}</style></head><body>${page.banner}<main><h1>${heading}</h1><p>${message}</p>${link}</main></body></html>`;
}
