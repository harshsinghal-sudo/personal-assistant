// Built-in entries for Slack's and Google's own MCP servers (PRD D1). Neither lets
// a client register itself, so each signs in with the app that comes with the repo
// (sharedApps.js), or with one the user creates (Settings → Tool servers holds its
// client ID and secret). A preset is used once
// it is signed in; an mcp.json entry with the same name can change its
// allowTools, timeoutMs or disabled, and inherits the rest. Another account of a
// preset (a second Slack workspace) is added in mcp.json with "preset".
//
// Gmail, Google Calendar and Google Drive are three servers behind one Google
// sign-in (SIGN_INS.google): one client, one consent, one token for all three.

const SLACK_REDIRECT_URI = "http://localhost:3118/oauth/slack";

// Read-only user scopes: search and read conversations, people, files and canvases.
const SLACK_READ_SCOPES = [
  "search:read.public",
  "search:read.private",
  "search:read.im",
  "search:read.mpim",
  "search:read.users",
  "search:read.files",
  "channels:history",
  "groups:history",
  "im:history",
  "mpim:history",
  "channels:read",
  "groups:read",
  "im:read",
  "mpim:read",
  "users:read",
  "users:read.email",
  "files:read",
  "canvases:read",
  "reactions:read",
  "emoji:read",
];

// Sending as the user, asked for only when Settings → Awake → "Send Slack replies" is
// on: the user's Slack app must list it too, or Slack refuses the sign-in.
const SLACK_SEND_SCOPES = ["chat:write"];
const SLACK_SEND_TOOLS = ["slack_send_message", "slack_schedule_message", "slack_send_message_draft"];

// Google's Workspace MCP servers (developers.google.com/workspace/guides/configure-mcp-servers).
// The app can't show MCP form elicitation, so it uses each server's /mcp/v1self
// endpoint, which leaves out the tools that need it (Gmail send, reply, forward).
const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  // Drafts: create_draft and update_draft. Sending isn't offered.
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.events.readonly",
  "https://www.googleapis.com/auth/calendar.events.freebusy",
  "https://www.googleapis.com/auth/drive.readonly",
];

/** Sign-ins that more than one preset shares, by name. */
const SIGN_INS = {
  google: {
    title: "Google Workspace",
    oauth: {
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      scopes: GOOGLE_SCOPES,
      // A refresh token, and a fresh consent so a changed scope list takes effect.
      extraAuthParams: { access_type: "offline", prompt: "consent" },
      // A Desktop app client: any 127.0.0.1 port, with its client secret.
      needsClientSecret: true,
    },
  },
};

const MCP_PRESETS = {
  slack: {
    title: "Slack",
    url: "https://mcp.slack.com/mcp",
    // Slack's tools may not mark themselves read-only, so its reads are named.
    // A tool here that marks itself as writing is still left out.
    readTools: [
      "slack_search_public",
      "slack_search_public_and_private",
      "slack_search_channels",
      "slack_search_users",
      "slack_read_channel",
      "slack_read_thread",
      "slack_read_canvas",
      "slack_read_user_profile",
    ],
    oauth: {
      authorizationUrl: "https://slack.com/oauth/v2_user/authorize",
      tokenUrl: "https://slack.com/api/oauth.v2.user.access",
      revocationUrl: "https://slack.com/api/auth.revoke",
      revokeToken: "access",
      scopes: SLACK_READ_SCOPES,
      scopeSeparator: ",",
      redirectUri: SLACK_REDIRECT_URI,
      // Slack signs MCP clients in as confidential clients: client ID and secret.
      needsClientSecret: true,
    },
  },
  gmail: {
    title: "Gmail",
    url: "https://gmailmcp.googleapis.com/mcp/v1self",
    signIn: "google",
    readTools: ["search_threads", "get_thread", "get_message", "list_labels", "list_drafts", "get_draft", "list_filters"],
    // Offered behind an approval card. Labels, trash and filters aren't offered.
    writeTools: ["create_draft", "update_draft"],
  },
  "google-calendar": {
    title: "Google Calendar",
    url: "https://calendarmcp.googleapis.com/mcp/v1self",
    signIn: "google",
    readTools: ["list_calendars", "list_events", "get_event", "search_events", "suggest_time"],
    writeTools: [],
  },
  "google-drive": {
    title: "Google Drive",
    url: "https://drivemcp.googleapis.com/mcp/v1self",
    signIn: "google",
    readTools: [
      "search_files",
      "list_recent_files",
      "get_file_metadata",
      "read_file_content",
      "get_file_permissions",
      "get_shared_drive_metadata",
      "list_file_revisions",
    ],
    writeTools: [],
  },
};

module.exports = {
  GOOGLE_SCOPES,
  MCP_PRESETS,
  SIGN_INS,
  SLACK_READ_SCOPES,
  SLACK_REDIRECT_URI,
  SLACK_SEND_SCOPES,
  SLACK_SEND_TOOLS,
};
