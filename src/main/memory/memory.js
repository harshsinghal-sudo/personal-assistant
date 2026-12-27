// The assistant's memory as one thing (PRD Phase 3 → Memory). Its layers:
//   1 what it knows            facts about the user      notes.js
//   2 what they're carrying    promises, waits, to-dos   matters.js
//   3 what happened            past chats, decisions     episodes.js
// and one search over all three, by meaning and by word (search.js). The conversation
// itself is short-term memory (brain/context.js), and what it learns about what matters
// to the user is in importance/.

const { NotesStore } = require("./notes");
const { MatterStore } = require("./matters");
const { EpisodeStore } = require("./episodes");
const { MemorySearch } = require("./search");
const { Reflector } = require("./reflect");
const { localParts } = require("../days");

/** A chat waits at most this long for search by meaning; then words alone do. */
const CONTEXT_WAIT_MS = 1_500;
const PAST_IN_PROMPT = 4;
const PAST_CHARS = 420;
const PLATE_IN_PROMPT = 12;

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

class Memory {
  /**
   * @param {{
   *   db: import("node:sqlite").DatabaseSync,
   *   embedder?: object | null,
   *   getModel?: Function | null,
   *   getSettings?: () => object,
   *   now?: () => number,
   *   timeZone?: () => string,
   *   log?: Function,
   * }} options
   */
  constructor({ db, embedder = null, getModel = null, getSettings = () => ({}), now = Date.now, timeZone = () => undefined, log = () => {} }) {
    this.getSettings = getSettings;
    this.now = now;
    this.timeZone = timeZone;
    this.log = log;
    this.notes = new NotesStore(db, { now });
    this.matters = new MatterStore(db, { now, timeZone });
    this.episodes = new EpisodeStore(db, { now });
    this.search = new MemorySearch(db, { embedder, now, log });
    this.reflector = getModel
      ? new Reflector({ notes: this.notes, matters: this.matters, episodes: this.episodes, search: this.search, getModel, now, timeZone, log })
      : null;
  }

  /** At start: old chats join memory, stale things leave it, and missing vectors get made. */
  async wakeUp() {
    this.prune();
    const added = this.episodes.backfill();
    const vectors = await this.search.fill();
    if (added || vectors) this.log("Memory: caught up", { chats: added, vectors });
  }

  prune() {
    this.notes.prune();
    this.matters.prune();
  }

  /**
   * What memory has for one request: the facts to prefer, past chats and decisions that
   * look related, and what's on the user's plate.
   */
  async forRequest(text, { chatId = null } = {}) {
    let results = [];
    try {
      results = await this.search.search(text, { limit: 12, chatId, timeoutMs: CONTEXT_WAIT_MS });
    } catch (error) {
      this.log("Memory: search failed", { error: String(error?.message ?? error).slice(0, 200) });
    }
    // With search by meaning working, a chance word in common isn't enough.
    const byMeaning = results.some((hit) => hit.alike !== null);
    const related = results.filter((hit) => !byMeaning || hit.alike !== null);
    const near = new Set(related.filter((hit) => hit.owner === "matter").map((hit) => hit.id));
    const open = this.matters.open();
    const plate = [...open.filter((m) => near.has(m.id)), ...open.filter((m) => !near.has(m.id))].slice(0, PLATE_IN_PROMPT);
    return {
      facts: related.filter((hit) => hit.owner === "fact").map((hit) => hit.id),
      past: related
        .filter((hit) => hit.owner === "episode")
        .slice(0, PAST_IN_PROMPT)
        .map((hit) => ({ at: hit.at, text: clip(hit.text, PAST_CHARS), area: hit.area })),
      plate,
      plateLeft: open.length - plate.length,
    };
  }

  /**
   * What memory has that may help with one message or meeting. Work only: whatever is
   * given to a drafted reply could end up in it, so nothing personal ever is.
   */
  async workFor(text) {
    try {
      const hits = await this.search.search(text, { limit: 10, area: "work", timeoutMs: CONTEXT_WAIT_MS });
      return hits
        .filter((hit) => hit.owner !== "episode" || hit.kind === "moment")
        .slice(0, 6)
        .map((hit) => `- ${hit.owner === "matter" ? "On their plate: " : ""}${clip(hit.text, 240)}`)
        .join("\n");
    } catch {
      return "";
    }
  }

  /** A look on purpose, by the recall tool or on the Memory page. */
  async recall(about, { chatId = null } = {}) {
    const results = await this.search.search(about, { limit: 8, chatId, nearest: true });
    return results.map((hit) => ({
      what: { fact: "fact", episode: hit.kind === "chat" ? "past chat" : "moment", matter: "on their plate" }[hit.owner],
      when: localParts(hit.at, this.timeZone()).date,
      text: clip(hit.text, 700),
      ...(hit.owner === "matter" ? { status: hit.kind.split(":")[1] } : {}),
      ...(hit.area === "personal" ? { private: true } : {}),
      ...(hit.loose ? { loose: true } : {}),
      ...(hit.link ? { link: hit.link } : {}),
    }));
  }

  /**
   * After a chat turn: the exchange goes into memory, and what's worth keeping from what
   * the user said becomes facts, moments and things on their plate.
   * @param {{ chatId: string, messageId: number, said: string, answered: string, before?: string,
   *   handled?: { kind: "fact" | "matter" | "reminder", id?: number, text: string }[] }} turn
   *   handled: what the chat's own tools already kept or closed
   * @returns {Promise<object[]>} steps to show under the reply
   */
  async keep({ chatId, messageId, said, answered, before = "", handled = [] }) {
    this.episodes.addExchange({ chatId, messageId, user: said, assistant: answered, at: this.now() });
    // A fact just saved by the remember tool must be findable, or it's kept twice.
    await this.search.fill();
    let steps = [];
    if (this.reflector && this.getSettings().learnFromChats !== false) {
      try {
        steps = await this.reflector.reflect({ chatId, said, before, handled });
      } catch (error) {
        this.log("Memory: nothing kept from a chat", { error: String(error?.message ?? error).slice(0, 200) });
      }
    }
    void this.search.fill();
    return steps;
  }

  /** Takes back something the assistant kept or closed by itself. */
  undo({ action, id, text, from }) {
    switch (action) {
      case "remembered":
        this.notes.undo(id);
        return true;
      case "forgot":
        return this.notes.add(String(text ?? ""), { source: "said" }).ok;
      case "kept":
        this.episodes.remove(id);
        return true;
      case "tracked":
        this.matters.drop(id, "Undone");
        return true;
      case "moved":
        return this.matters.update(id, { dueAt: Number.isFinite(from) ? from : null });
      case "closed":
        this.matters.reopen(id);
        return true;
      default:
        return false;
    }
  }

  /** For the Memory page. */
  overview() {
    return { facts: this.notes.list(), moments: this.episodes.moments(60), stats: this.stats() };
  }

  /** Forgets one layer, or all of them. The chats themselves stay in the chat list. */
  forget(what) {
    if (what === "facts" || what === "everything") this.notes.clear();
    if (what === "past" || what === "everything") this.episodes.clear();
    if (what === "everything") this.matters.clear();
  }

  stats() {
    return { facts: this.notes.count(), ...this.episodes.counts(), carrying: this.matters.counts().open, search: this.search.stats() };
  }
}

module.exports = { Memory };
