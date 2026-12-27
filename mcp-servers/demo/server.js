#!/usr/bin/env node
// Demo MCP server for checking the assistant's tool bridge end to end.
// get_current_time and count_words are read-only, so they're offered without an
// allowTools list. save_note changes something (a list kept in memory until the
// server stops), so it's offered only when mcp.json allows it, and the assistant
// asks before running it: the way to try an approval card.

const path = require("path");
const { createStdioServer } = require(path.join(__dirname, "..", "lib", "stdioServer"));

const notes = [];

createStdioServer({
  name: "assistant-demo",
  tools: [
    {
      name: "get_current_time",
      description: "Get the current date and time, optionally in a given IANA time zone.",
      inputSchema: {
        type: "object",
        properties: {
          timezone: {
            type: "string",
            description: 'IANA time zone such as "Asia/Kolkata"; defaults to this computer\'s.',
          },
        },
      },
      annotations: { readOnlyHint: true },
      handler: ({ timezone }) => {
        const options = { dateStyle: "full", timeStyle: "long" };
        if (timezone) options.timeZone = timezone;
        return new Date().toLocaleString("en-US", options);
      },
    },
    {
      name: "count_words",
      description: "Count the words and characters in a piece of text.",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", description: "The text to count." } },
        required: ["text"],
      },
      annotations: { readOnlyHint: true },
      handler: ({ text }) => {
        if (typeof text !== "string") throw new Error("text must be a string");
        const words = text.trim() ? text.trim().split(/\s+/).length : 0;
        return `${words} words, ${text.length} characters`;
      },
    },
    {
      name: "save_note",
      description: "Save a short note for the user. Kept only until the demo server stops.",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", description: "The note, under 500 characters." } },
        required: ["text"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      handler: ({ text }) => {
        if (typeof text !== "string" || !text.trim() || text.length > 500) throw new Error("text must be 1-500 characters");
        notes.push(text.trim());
        return `Saved note #${notes.length}.`;
      },
    },
  ],
});
