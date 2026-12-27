// Awake mode's sources (PRD Phase 2, Awake mode → 1. Watch): what's new in Slack,
// Gmail and Google Calendar since the last check, as items for ranking (importance/).
// Everything here is read-only. Message text is never written to disk.

/** A Slack search answer is JSON with the results as markdown, or the markdown itself. */
function unwrapSlack(text) {
  try {
    const json = JSON.parse(text);
    if (typeof json?.results === "string") return json.results;
    if (typeof json?.messages === "string") return json.messages;
  } catch {
    // Plain text.
  }
  return String(text ?? "");
}

/** Slack markup made readable: mentions by name, links with their label. */
function readableSlack(text) {
  return String(text ?? "")
    .replace(/<@([UW][A-Z0-9]+)\|([^>]+)>/g, "@$2")
    .replace(/<@([UW][A-Z0-9]+)>/g, "@$1")
    .replace(/<#([CG][A-Z0-9]+)\|([^>]*)>/g, (_m, id, name) => `#${name || id}`)
    .replace(/<!(here|channel|everyone)[^>]*>/g, "@$1")
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<(https?:\/\/[^>]+)>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

/** "Rakesh Kumar Gupta (ID: U0123ABCDEF), Jai (ID: U0456ABCDEF)" → [{ name, id }] */
function parseParticipants(line) {
  const out = [];
  for (const match of String(line ?? "").matchAll(/([^,(]+?)\s*\(ID:\s*([UW][A-Z0-9]+)\)/g)) {
    out.push({ name: match[1].trim(), id: match[2] });
  }
  return out;
}

/**
 * Messages from a slack_search_* answer (detailed format).
 * @returns {{ channelId: string, channelName: string, isDm: boolean, isGroupDm: boolean,
 *   participants: { name: string, id: string }[], fromName: string, fromId: string | null, isBot: boolean,
 *   ts: string, threadTs: string | null, permalink: string | null, replyCount: number, text: string }[]}
 */
function parseSlackSearch(answer) {
  const markdown = unwrapSlack(answer);
  const blocks = markdown.split(/^### Result \d+ of \d+\s*$/m).slice(1);
  const messages = [];
  for (const raw of blocks) {
    const block = raw.split(/\n---\s*(?:\n|$)/)[0];
    const channel = block.match(/^Channel:\s*(.+?)\s*\(ID:\s*([A-Z0-9]+)\)/m);
    const ts = block.match(/^Message_ts:\s*(\d+\.\d+)/m)?.[1];
    if (!channel || !ts) continue;
    const from = block.match(/^From:\s*(.+?)\s*(?:<([^>]*)>)?\s*\(ID:\s*([A-Z0-9]+)\)[ \t]*(\[BOT\])?/m);
    const permalink = block.match(/^Permalink:\s*\[[^\]]*\]\((https:\/\/[^)\s]+)\)/m)?.[1] ?? null;
    let threadTs = null;
    if (permalink) {
      try {
        threadTs = new URL(permalink).searchParams.get("thread_ts");
      } catch {
        threadTs = null;
      }
    }
    const textStart = block.search(/^Text:/m);
    const text =
      textStart === -1
        ? ""
        : block
            .slice(textStart)
            .replace(/^Text:[^\n]*\n?/, "")
            .split("\n")
            .map((line) => line.replace(/^> ?/, ""))
            .join("\n")
            .trim();
    const channelName = channel[1].trim();
    const channelId = channel[2];
    const isGroupDm = /^group dm$/i.test(channelName) || channelId.startsWith("G") && /dm/i.test(channelName);
    const isDm = isGroupDm || /^dm$/i.test(channelName) || channelId.startsWith("D");
    messages.push({
      channelId,
      channelName,
      isDm,
      isGroupDm,
      participants: parseParticipants(block.match(/^Participants:\s*(.+)$/m)?.[1]),
      fromName: from ? from[1].trim() : "",
      fromId: from ? from[3] : null,
      isBot: Boolean(from?.[4]),
      ts,
      threadTs: threadTs && threadTs !== ts ? threadTs : null,
      permalink,
      replyCount: Number(block.match(/^Reply count:\s*(\d+)/m)?.[1] ?? 0),
      text,
    });
  }
  return messages;
}

/** The cursor for the next page of a Slack search, or null on the last one. */
function nextPage(answer) {
  try {
    return JSON.parse(answer)?.pagination_info?.match(/cursor `([^`]+)`/)?.[1] ?? null;
  } catch {
    return null;
  }
}

const tsMs = (ts) => Math.round(Number(ts) * 1000);

/** How many other people a message tags; @here and @channel count as several. */
function othersTagged(text, me) {
  if (/<!(?:here|channel|everyone|subteam)/.test(text)) return 3;
  const ids = new Set([...text.matchAll(/<@([UW][A-Z0-9]+)/g)].map((match) => match[1]));
  ids.delete(me);
  return ids.size;
}

/** Where a Slack message sits: one conversation for a DM, one thread otherwise. */
function slackGroup(message) {
  if (message.threadTs) return `slack:${message.channelId}:${message.threadTs}`;
  if (message.isDm) return `slack:${message.channelId}`;
  return `slack:${message.channelId}:${message.ts}`;
}

/** "Group DM" with its people, "DM", or the channel name. */
function slackPlace(message, me) {
  if (!message.isDm) return message.channelName.startsWith("#") ? message.channelName : `#${message.channelName}`;
  if (!message.isGroupDm) return "DM";
  const others = message.participants.filter((p) => p.id !== me).map((p) => p.name.split(" ")[0]);
  return others.length ? `Group DM with ${others.slice(0, 3).join(", ")}${others.length > 3 ? "…" : ""}` : "Group DM";
}

/** "ok thanks", "👍", "haha": a line nobody expects an answer to. */
function isChatter(text) {
  const words = readableSlack(text).replace(/:[a-z0-9_+-]+:/gi, " ").match(/[\p{L}\p{N}]+/gu) ?? [];
  return !text.includes("?") && words.length <= 3;
}

/**
 * Turns new Slack messages into items: the user's own messages, muted channels and
 * conversations they already answered are left out. Everything new in one conversation
 * or thread is one item, so a question followed by a joke is still read as a question.
 * @param {{ messages: ReturnType<typeof parseSlackSearch>, mine: ReturnType<typeof parseSlackSearch>,
 *   me: string, muted?: string[], account?: string }} input
 * @returns {{ items: object[], seen: { key: string, at: number }[],
 *   answered: { key: string, who: string, whoId: string, place: string, placeId: string | null }[] }}
 *   answered: what the user replied to before it was ever ranked
 */
function slackItems({ messages, mine, me, muted = [], account = "slack" }) {
  const mutedNames = new Set(muted.map((name) => name.replace(/^#/, "").toLowerCase()));
  const lastMine = new Map();
  for (const message of mine) {
    const group = slackGroup(message);
    lastMine.set(group, Math.max(lastMine.get(group) ?? 0, tsMs(message.ts)));
    // A reply in a thread also answers the thread's top message.
    if (message.threadTs) {
      const parent = `slack:${message.channelId}:${message.threadTs}`;
      lastMine.set(parent, Math.max(lastMine.get(parent) ?? 0, tsMs(message.ts)));
    }
  }
  const placeId = (m) => (m.isDm && !m.isGroupDm ? null : m.channelId);
  const byKey = new Map();
  for (const message of messages) byKey.set(`slack:${message.channelId}:${message.ts}`, message);
  const groups = new Map();
  const seen = [];
  const quick = new Map();
  for (const [key, message] of byKey) {
    const at = tsMs(message.ts);
    const fromMe = message.fromId === me;
    const isMuted = !message.isDm && mutedNames.has(message.channelName.replace(/^#/, "").toLowerCase());
    const answered = (lastMine.get(slackGroup(message)) ?? 0) > at;
    if (fromMe || isMuted || answered || !message.text) {
      seen.push({ key, at });
      if (answered && !fromMe && !isMuted && message.fromId && !message.isBot && !isChatter(message.text)) {
        quick.set(slackGroup(message), { key, who: message.fromName, whoId: message.fromId, place: slackPlace(message, me), placeId: placeId(message) });
      }
      continue;
    }
    const group = slackGroup(message);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push({ key, message, at });
  }
  const items = [];
  for (const [group, entries] of groups) {
    entries.sort((a, b) => a.at - b.at);
    const latest = entries.at(-1);
    for (const earlier of entries.slice(0, -1)) seen.push({ key: earlier.key, at: earlier.at });
    const m = latest.message;
    const several = new Set(entries.map((entry) => entry.message.fromId)).size > 1;
    const named = entries.filter((entry) => entry.message.text.includes(`<@${me}`));
    items.push({
      key: latest.key,
      source: "slack",
      kind: m.isDm ? "dm" : "mention",
      who: m.fromName,
      whoId: m.fromId,
      place: slackPlace(m, me),
      link: m.permalink,
      at: latest.at,
      text: entries.map((entry) => `${several ? `${entry.message.fromName}: ` : ""}${readableSlack(entry.message.text)}`).join("\n"),
      /** The first of the new messages: what came before it is context. */
      sinceTs: entries[0].message.ts,
      context: "",
      // What code can tell about it, for ranking (importance/features.js).
      about: {
        groupDm: m.isGroupDm,
        people: m.participants.length || null,
        named: named.length > 0,
        othersTagged: Math.min(...(named.length ? named : [latest]).map((entry) => othersTagged(entry.message.text, me))),
        bot: m.isBot,
        othersReplied: !m.isDm && m.replyCount > 0,
        placeId: placeId(m),
      },
      ref: {
        account,
        channel: m.channelId,
        ts: m.ts,
        threadTs: m.threadTs,
        isDm: m.isDm,
        permalink: m.permalink,
        whoId: m.fromId,
        group,
      },
    });
  }
  return { items, seen, answered: [...quick.values()] };
}

/** "Priya Shah <priya@x.com>" → { name, email } */
function parseAddress(value) {
  const text = String(value ?? "").trim();
  const match = text.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (match) return { name: match[1].trim() || match[2].trim(), email: match[2].trim().toLowerCase() };
  return { name: text, email: text.includes("@") ? text.toLowerCase() : "" };
}

const NO_REPLY = /(^|[.\-_+])(no-?reply|do-?not-?reply|notifications?|mailer-daemon|alerts?|bounce)([.\-_+@]|$)/i;

/**
 * New inbox threads as items: threads whose newest message is the user's own (SENT),
 * drafts and no-reply senders are left out.
 * @param {{ threads?: object[] } | null} structured search_threads' structuredContent
 * @param {{ account?: string }} [options]
 */
function gmailItems(structured, { account = "gmail" } = {}) {
  const items = [];
  const seen = [];
  /** Threads whose newest message is the user's: they answered. */
  const answered = [];
  for (const thread of Array.isArray(structured?.threads) ? structured.threads : []) {
    const messages = Array.isArray(thread.messages) ? thread.messages : [];
    const latest = messages.at(-1);
    if (!thread.id || !latest?.id) continue;
    const key = `gmail:${thread.id}:${latest.id}`;
    const at = Number(latest.internalDate) || Date.parse(latest.date) || 0;
    const labels = Array.isArray(latest.labelIds) ? latest.labelIds : [];
    const sender = parseAddress(latest.sender);
    const display =
      (Array.isArray(latest.addressDisplayNames) ? latest.addressDisplayNames : []).find(
        (entry) => entry?.emailAddress?.toLowerCase() === sender.email
      )?.displayName ?? sender.name;
    if (labels.includes("SENT")) answered.push(thread.id);
    if (labels.includes("SENT") || labels.includes("DRAFT") || NO_REPLY.test(sender.email.split("@")[0] ?? "")) {
      seen.push({ key, at });
      continue;
    }
    const subject = String(latest.subject ?? "").trim() || "(no subject)";
    items.push({
      key,
      source: "gmail",
      kind: "email",
      who: display || sender.email,
      whoEmail: sender.email,
      place: "Email",
      link: latest.viewUrl ?? thread.viewUrl ?? null,
      at,
      text: `Subject: ${subject}\n${String(latest.snippet ?? "").trim()}`,
      context: "",
      important: labels.includes("IMPORTANT"),
      unread: labels.includes("UNREAD"),
      messageCount: Number(thread.messageCount) || messages.length,
      ref: {
        account,
        threadId: thread.id,
        messageId: latest.id,
        from: sender.email,
        subject,
        viewUrl: latest.viewUrl ?? thread.viewUrl ?? null,
        group: `gmail:${thread.id}`,
      },
    });
  }
  return { items, seen, answered };
}

const MIN_WINDOW_MS = 30 * 60 * 1000;
const RESTRICTED = /DLP|grounding polic|restricted/i;
const isoSeconds = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

/**
 * Events between start and end. Google refuses a whole list_events call when one
 * event in range is restricted by the company's data protection (D21), so a refused
 * window is halved until each part works; a refused part of 30 minutes or less is
 * reported as restricted. Windows left when the call budget runs out are reported as
 * unexplored, not restricted: the next run, skipping the known restricted slots, gets
 * to them.
 * @param {(args: object) => Promise<{ ok: boolean, isError?: boolean, text?: string, structured?: any, error?: string }>} listEvents
 * @returns {Promise<{ events: object[], restricted: { start: number, end: number }[], unexplored: { start: number, end: number }[] }>}
 */
async function listEventsSplit(listEvents, start, end, { minWindowMs = MIN_WINDOW_MS, maxCalls = 24, known = [] } = {}) {
  const events = new Map();
  const restricted = [];
  const unexplored = [];
  let calls = 0;
  // Slots refused last time are skipped, so a refresh costs one call per gap.
  const skip = mergeSlots(known.filter((slot) => slot.end > start && slot.start < end));
  const visit = async (from, to) => {
    if (calls >= maxCalls) {
      unexplored.push({ start: from, end: to });
      return;
    }
    calls++;
    const result = await listEvents({ startTime: isoSeconds(from), endTime: isoSeconds(to), pageSize: 50 });
    if (!result?.ok) throw new Error(result?.error ?? "Calendar didn't answer");
    if (result.isError) {
      if (!RESTRICTED.test(result.text ?? "")) throw new Error(String(result.text ?? "Calendar refused").slice(0, 200));
      if (to - from <= minWindowMs) {
        restricted.push({ start: from, end: to });
        return;
      }
      const middle = from + Math.round((to - from) / 2 / 60_000) * 60_000;
      await visit(from, middle);
      await visit(middle, to);
      return;
    }
    const list = result.structured?.events ?? [];
    for (const event of Array.isArray(list) ? list : []) {
      if (!event?.id) continue;
      events.set(`${event.id}:${event.start?.dateTime ?? event.start?.date ?? ""}`, event);
    }
  };
  let cursor = start;
  for (const slot of skip) {
    if (slot.start > cursor) await visit(cursor, slot.start);
    restricted.push({ start: Math.max(slot.start, start), end: Math.min(slot.end, end) });
    cursor = Math.max(cursor, slot.end);
  }
  if (cursor < end) await visit(cursor, end);
  const sorted = [...events.values()].sort((a, b) => eventStart(a) - eventStart(b));
  return { events: sorted, restricted: mergeSlots(restricted), unexplored: mergeSlots(unexplored) };
}

function mergeSlots(slots) {
  const sorted = [...slots].sort((a, b) => a.start - b.start);
  const out = [];
  for (const slot of sorted) {
    const last = out.at(-1);
    if (last && slot.start <= last.end) last.end = Math.max(last.end, slot.end);
    else out.push({ ...slot });
  }
  return out;
}

const eventStart = (event) => Date.parse(event?.start?.dateTime ?? event?.start?.date ?? "") || 0;
const eventEnd = (event) => Date.parse(event?.end?.dateTime ?? event?.end?.date ?? "") || 0;

function selfAttendee(event) {
  return (Array.isArray(event?.attendees) ? event.attendees : []).find((a) => a?.self) ?? null;
}

/** People on an event besides the user. */
function otherAttendees(event) {
  return (Array.isArray(event?.attendees) ? event.attendees : []).filter((a) => a && !a.self && !a.resource);
}

/** A short, plain description of an event for briefs and the morning brief. */
function describeEvent(event, timeZone) {
  const start = eventStart(event);
  const allDay = !event?.start?.dateTime;
  const time = allDay
    ? "all day"
    : new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone }).format(start);
  const others = otherAttendees(event);
  const organizer = event?.organizer?.self ? "you" : (event?.organizer?.displayName ?? event?.organizer?.email ?? "");
  return {
    title: String(event?.summary ?? "(no title)").trim(),
    time,
    allDay,
    start,
    end: eventEnd(event),
    guests: others.length,
    guestNames: others.slice(0, 6).map((a) => a.displayName ?? a.email).filter(Boolean),
    organizer,
    response: selfAttendee(event)?.responseStatus ?? null,
    joinUrl: typeof event?.conferenceUrl === "string" ? event.conferenceUrl : null,
    link: typeof event?.htmlLink === "string" ? event.htmlLink : null,
  };
}

/** The part of an event id its whole series shares, or null for a one-off. */
function seriesOf(event) {
  if (event?.recurringEventId) return String(event.recurringEventId);
  return String(event?.id ?? "").match(/^(.+)_\d{8}(?:T\d{6}Z?)?$/)?.[1] ?? null;
}

const SMALL_MEETING = 3;
const BIG_MEETING = 8;

/**
 * Calendar items: invitations still waiting for the user's answer, and meetings starting
 * soon that are worth preparing for. A repeating meeting's invitations are one item, not
 * one a day, and a routine group meeting isn't one at all: its calendar alert is enough.
 */
function calendarItems(events, { now, soonMs = 20 * 60 * 1000, timeZone, account = "google-calendar" }) {
  const items = [];
  const invited = new Set();
  const sorted = [...events].sort((a, b) => eventStart(a) - eventStart(b));
  for (const event of sorted) {
    if (event?.status === "cancelled" || (event?.eventType && event.eventType !== "default" && event.eventType !== "DEFAULT")) continue;
    const info = describeEvent(event, timeZone);
    const series = seriesOf(event);
    const ref = { account, eventId: event.id, series, start: info.start, end: info.end, link: info.link, joinUrl: info.joinUrl };
    const about = { recurring: Boolean(series), guests: info.guests, small: info.guests > 0 && info.guests <= SMALL_MEETING, big: info.guests > BIG_MEETING };
    const base = { source: "calendar", who: info.organizer || null, place: "Calendar", at: info.start, event: info, about, ref };
    if (info.response === "needsAction" && info.start > now && !(series && invited.has(series))) {
      if (series) invited.add(series);
      items.push({
        ...base,
        key: series ? `cal:invite:${series}` : `cal:invite:${event.id}:${info.start}`,
        kind: "invite",
        link: info.link,
        expiresAt: series ? null : info.start,
      });
    }
    const startsSoon = !info.allDay && info.start > now - 5 * 60 * 1000 && info.start <= now + soonMs;
    const routine = (about.recurring && !about.small) || about.big;
    if (startsSoon && info.response !== "declined" && info.guests > 0 && !routine) {
      items.push({
        ...base,
        key: `cal:soon:${event.id}:${info.start}`,
        kind: "meeting",
        link: info.joinUrl ?? info.link,
        expiresAt: info.end || info.start + 60 * 60 * 1000,
      });
    }
  }
  return items;
}

module.exports = {
  calendarItems,
  describeEvent,
  gmailItems,
  isChatter,
  isoSeconds,
  listEventsSplit,
  nextPage,
  otherAttendees,
  parseAddress,
  parseSlackSearch,
  readableSlack,
  seriesOf,
  slackGroup,
  slackItems,
  unwrapSlack,
};
