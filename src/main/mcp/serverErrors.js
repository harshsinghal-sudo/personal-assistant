"use strict";

// Turns a tool server's failure into words for Settings and for the assistant.
// The raw error still goes to the log.

// Slack answers this when the Slack app's own MCP switch is off. The link it
// gives is the app's settings page; only an api.slack.com app page is kept.
const SLACK_MCP_OFF = /not enabled for Slack MCP server access/i;
const SLACK_APP_PAGE = /https:\\?\/\\?\/api\.slack\.com\\?\/apps\\?\/([A-Z0-9]{6,20})\\?\/[a-z-]+/;

// Google answers 403 SERVICE_DISABLED, with a console link, when a project hasn't
// turned on an API (an MCP service such as gmailmcp, or the product API under it).
const GOOGLE_API_OFF = /SERVICE_DISABLED|has not been used in project|is disabled\. Enable it/i;
const GOOGLE_CONSOLE_LINK = /https:\/\/console\.(?:developers|cloud)\.google\.com\/apis\/(?:api|library)\/[a-z0-9.-]+(?:\/overview)?\?project=[a-z0-9-]+/i;
const GOOGLE_API_NAME = /([a-z0-9-]+\.googleapis\.com)/i;
// A Google MCP server that lists its tools but refuses the sign-in gives no reason.
// Its calls then say the API is off, which is by far the usual cause.
const GOOGLE_SILENT_403 = /HTTP 403: the server at ([a-z]+mcp\.googleapis\.com) listed its tools but refused/i;
const GOOGLE_API_TITLES = {
  "gmailmcp.googleapis.com": "Gmail MCP API",
  "calendarmcp.googleapis.com": "Google Calendar MCP API",
  "drivemcp.googleapis.com": "Google Drive MCP API",
};

const MAX_CHARS = 300;

/**
 * @param {string | null | undefined} error
 * @returns {{ message: string, fixUrl: string | null } | null}
 */
function describeServerError(error) {
  if (!error) return null;
  const text = String(error);
  if (SLACK_MCP_OFF.test(text)) {
    const app = text.match(SLACK_APP_PAGE)?.[1];
    return {
      message:
        "Slack refused this Slack app: its MCP access is off. In the app's settings, open Agents (or Agents & AI Apps) and turn on the Slack MCP Server, then press Reload.",
      fixUrl: app ? `https://api.slack.com/apps/${app}/app-assistant` : "https://api.slack.com/apps",
    };
  }
  const silent = text.match(GOOGLE_SILENT_403);
  if (silent) {
    const host = silent[1].toLowerCase();
    return {
      message: `Google refused this sign-in. Usually that means the ${GOOGLE_API_TITLES[host] ?? host} is off in your Google Cloud project. Turn it on in the project your client is in, wait a minute, then press Reload.`,
      fixUrl: `https://console.cloud.google.com/apis/library/${host}`,
    };
  }
  if (GOOGLE_API_OFF.test(text)) {
    const api = text.match(GOOGLE_API_NAME)?.[1];
    return {
      message: `Google says ${api ?? "an API this needs"} is off in your Google Cloud project. Turn it on, wait a minute, then press Reload.`,
      fixUrl: text.match(GOOGLE_CONSOLE_LINK)?.[0] ?? "https://console.cloud.google.com/apis/library",
    };
  }
  const oneLine = text.replace(/\s+/g, " ").trim();
  return {
    message: oneLine.length > MAX_CHARS ? `${oneLine.slice(0, MAX_CHARS - 1)}…` : oneLine,
    fixUrl: null,
  };
}

module.exports = { describeServerError };
