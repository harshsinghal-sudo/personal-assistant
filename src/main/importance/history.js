// Learning from the past (PRD Phase 3 → Importance): who the user answered in Slack over
// the last month, so the first ranking already fits them instead of starting from zero.
// It reads with the user's own Slack sign-in, a page at a time with pauses, and keeps only
// counts per person and channel: never a message, its words or a summary of it.

const { isChatter, nextPage, parseSlackSearch, slackGroup } = require("../awake/sources");

const DAY = 24 * 60 * 60 * 1000;
const LOOKBACK_DAYS = 30;
/** Per search. Slack returns 20 messages a page. */
const MAX_PAGES = 40;
const PAUSE_MS = 3_000;
const RESULT_CHARS = 60_000;
/** An answer this long after still answers it. */
const DM_ANSWER_MS = DAY;
const THREAD_ANSWER_MS = 2 * DAY;
/** Messages from one person this close together are one ask. */
const BURST_MS = 30 * 60 * 1000;

const tsMs = (message) => Number(message.ts) * 1000;

/**
 * Counts, from messages in memory, how often the user answered each person and place.
 * @param {{ received: object[], sent: object[], me: string, until: number }} input
 *   until: messages too new to judge are left for the live loop
 * @returns {{ kind: "person" | "place", id: string, name: string, asked: number, answered: number, at: number }[]}
 */
function countAnswers({ received, sent, me, until }) {
  const mine = new Map();
  for (const message of sent) {
    const group = slackGroup(message);
    if (!mine.has(group)) mine.set(group, []);
    mine.get(group).push(tsMs(message));
  }
  for (const times of mine.values()) times.sort((a, b) => a - b);

  const counts = new Map();
  const add = (kind, id, name, answered, at) => {
    if (!id) return;
    const key = `${kind}:${id}`;
    const entry = counts.get(key) ?? { kind, id, name, asked: 0, answered: 0, at: 0 };
    entry.asked += 1;
    entry.answered += answered ? 1 : 0;
    entry.at = Math.max(entry.at, at);
    counts.set(key, entry);
  };

  const seen = new Set();
  /** The last message counted per conversation and person. */
  const last = new Map();
  for (const message of [...received].sort((a, b) => Number(a.ts) - Number(b.ts))) {
    const at = tsMs(message);
    const id = `${message.channelId}:${message.ts}`;
    if (seen.has(id) || at > until || !message.fromId || message.fromId === me || message.isBot || isChatter(message.text)) continue;
    seen.add(id);
    // In a group, only what names the user was asked of them.
    if (message.isGroupDm && !message.text.includes(`<@${me}`)) continue;
    const group = slackGroup(message);
    const answers = mine.get(group) ?? [];
    const burst = `${group}:${message.fromId}`;
    const before = last.get(burst);
    last.set(burst, at);
    if (before && at - before < BURST_MS && !answers.some((time) => time > before && time < at)) continue;
    const answered = answers.some((time) => time > at && time - at <= (message.isDm && !message.threadTs ? DM_ANSWER_MS : THREAD_ANSWER_MS));
    add("person", message.fromId, message.fromName, answered, at);
    if (!message.isDm || message.isGroupDm) {
      add("place", message.channelId, message.isDm ? "Group DM" : message.channelName.startsWith("#") ? message.channelName : `#${message.channelName}`, answered, at);
    }
  }
  return [...counts.values()];
}

/**
 * Reads the last month a page at a time and adds what it learned.
 * @param {{
 *   search: (args: object) => Promise<{ ok: boolean, isError?: boolean, text?: string, error?: string }>,
 *   me: string, store: import("./store").ImportanceStore, now?: () => number,
 *   pause?: (ms: number) => Promise<void>, stopped?: () => boolean,
 * }} options search: one Slack search call
 * @returns {Promise<{ ok: boolean, messages: number, people: number, pages: number, error?: string }>}
 */
async function learnFromHistory({ search, me, store, now = Date.now, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), stopped = () => false }) {
  const until = now() - THREAD_ANSWER_MS;
  const from = now() - LOOKBACK_DAYS * DAY;
  const after = String(Math.floor(from / 1000));
  const day = new Date(from - DAY).toISOString().slice(0, 10);
  let pages = 0;
  const ask = (args, cursor) =>
    search({ after, sort: "timestamp", limit: 20, response_format: "detailed", include_context: false, natural_language_query: "", ...args, ...(cursor ? { cursor } : {}) });
  const read = async (args) => {
    const messages = [];
    let cursor = null;
    for (let page = 0; page < MAX_PAGES && !stopped(); page++) {
      let result = await ask(args, cursor);
      if (!result?.ok || result.isError) {
        // Slack may be asking to slow down: once more, later.
        await pause(PAUSE_MS * 10);
        result = await ask(args, cursor);
      }
      if (!result?.ok || result.isError) {
        if (!page) return { ok: false, messages, error: String(result?.error ?? result?.text ?? "failed").slice(0, 200) };
        break;
      }
      const found = parseSlackSearch(result.text);
      messages.push(...found);
      pages += 1;
      cursor = nextPage(result.text);
      if (!cursor || !found.length) return { ok: true, messages, whole: true };
      await pause(PAUSE_MS);
    }
    return { ok: true, messages, whole: false };
  };
  // The same three searches as a normal check (awake.js), reaching further back.
  const searches = [
    { filters: `from:<@${me}> after:${day}` },
    { filters: `after:${day}`, channel_types: "im,mpim" },
    { keywords: [`<@${me}>`] },
  ];
  const found = [];
  for (const args of searches) {
    const result = await read(args);
    if (!result.ok || stopped()) return { ok: false, messages: 0, people: 0, pages, error: result.error ?? "Stopped" };
    found.push(result);
  }
  const [mine, dms, mentions] = found;
  const sent = mine.messages;
  // The user's own messages may run out of pages before a month back. Before the oldest
  // of them, an answer can't be told from no answer, so nothing there is counted.
  const since = mine.whole ? from : sent.reduce((oldest, message) => Math.min(oldest, tsMs(message)), until);
  const received = [...dms.messages, ...mentions.messages].filter((message) => tsMs(message) >= since);
  const counts = countAnswers({ received, sent, me, until });
  for (const { kind, id, name, asked, answered, at } of counts) store.addHabit(kind, id, { name, asked, answered, at });
  store.addThreads(sent.filter((message) => message.threadTs).map(slackGroup).reverse());
  return { ok: true, messages: received.length + sent.length, people: counts.filter((entry) => entry.kind === "person").length, pages };
}

module.exports = { countAnswers, learnFromHistory, LOOKBACK_DAYS };
