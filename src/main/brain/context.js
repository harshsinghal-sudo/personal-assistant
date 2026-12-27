// The context builder (PRD v5.0, The parts → 2. Context): everything a request needs
// besides the user's own words, gathered in one place before the model is called.
//   conversation : this chat's earlier turns (short-term)
//   about you    : the profile the user wrote, and the notes the assistant keeps
//   memory       : related past chats and decisions, and what's on the user's plate
//   directory    : people and channels named in this request, already resolved
// What a tool looks up during the request isn't here: it arrives as tool results.

const { serverLabel } = require("./tools");

/** Earlier turns sent with each request. */
const HISTORY_TURNS = 12;
/** The most recent turns are sent whole, with their tool calls and results. */
const FULL_TURNS = 3;
/** Whole turns kept in memory (never on disk): tool results hold Slack text. */
const MEMORY_LIMIT = 60;

class ContextBuilder {
  /**
   * @param {{
   *   store: import("../store").ChatStore,
   *   profile?: import("../memory/profile").ProfileStore | null,
   *   notes?: import("../memory/notes").NotesStore | null,
   *   directory?: import("../memory/directory").DirectoryStore | null,
   *   memory?: import("../memory/memory").Memory | null,
   *   log?: (message: string, meta?: object) => void,
   * }} options
   */
  constructor({ store, profile = null, notes = null, directory = null, memory = null, log = () => {} }) {
    this.store = store;
    this.profile = profile;
    this.memory = memory;
    this.notes = notes;
    this.directory = directory;
    this.log = log;
    /** @type {Map<number, object[]>} assistant message id → that turn's full model messages */
    this.fullTurns = new Map();
  }

  /** Keeps a finished turn's full messages (tool calls and results) for the next few turns. */
  rememberTurn(assistantMessageId, messages) {
    if (!Number.isInteger(assistantMessageId) || !Array.isArray(messages)) return;
    this.fullTurns.set(assistantMessageId, messages);
    while (this.fullTurns.size > MEMORY_LIMIT) this.fullTurns.delete(this.fullTurns.keys().next().value);
  }

  /** The conversation so far: older turns as text, the last few whole. */
  history(chatId) {
    const rows = chatId ? (this.store.getChat(chatId)?.messages ?? []) : [];
    const turns = [];
    for (let i = 0; i < rows.length; i++) {
      const reply = rows[i + 1];
      if (rows[i].role !== "user" || reply?.role !== "assistant" || reply.status === "error") continue;
      turns.push({ user: rows[i], reply });
    }
    const recent = turns.slice(-HISTORY_TURNS);
    const messages = [];
    recent.forEach(({ user, reply }, index) => {
      const full = index >= recent.length - FULL_TURNS ? this.fullTurns.get(reply.id) : null;
      if (full) {
        messages.push(...full);
        return;
      }
      const trace = reply.steps?.length
        ? `\n\n[Tools used: ${reply.steps.map((step) => step.label).join(", ")}]`
        : "";
      const said = reply.text || (reply.status === "stopped" ? "(stopped before answering)" : "(no answer)");
      messages.push({ role: "user", content: user.text });
      messages.push({ role: "assistant", content: said + trace });
    });
    return messages;
  }

  /** What the assistant said last in this chat, or "". */
  lastReply(chatId) {
    const rows = chatId ? (this.store.getChat(chatId)?.messages ?? []) : [];
    return rows.findLast((row) => row.role === "assistant" && row.status === "done")?.text ?? "";
  }

  /**
   * Everything one request needs. A part that fails to load is left out, never the turn.
   * @param {{ chatId: string | null, text: string }} request
   */
  async build({ chatId, text }) {
    const history = this.history(chatId);
    let about = "";
    let notes = { notes: [], left: 0 };
    let people = [];
    let remembered = null;
    try {
      remembered = (await this.memory?.forRequest(text, { chatId })) ?? null;
    } catch (error) {
      this.log("Couldn't search memory", { error: error.message });
    }
    try {
      about = this.profile?.summary() ?? "";
    } catch (error) {
      this.log("Couldn't read the profile", { error: error.message });
    }
    try {
      if (this.notes) notes = this.notes.forPrompt(text, { found: remembered?.facts ?? [] });
    } catch (error) {
      this.log("Couldn't read notes", { error: error.message });
    }
    try {
      const matches = this.directory?.match(text) ?? [];
      const workspaces = new Set(matches.map((entry) => entry.workspace));
      people = matches.map((entry) => ({
        kind: entry.kind,
        id: entry.id,
        name: entry.name,
        title: entry.title ?? null,
        // Named only when the matches span more than one account.
        account: workspaces.size > 1 ? serverLabel(entry.workspace) : null,
      }));
    } catch (error) {
      this.log("Couldn't read the directory", { error: error.message });
    }
    return {
      history,
      about,
      notes: notes.notes,
      notesLeft: notes.left,
      directory: people,
      plate: remembered?.plate ?? [],
      plateLeft: remembered?.plateLeft ?? 0,
      past: remembered?.past ?? [],
    };
  }
}

module.exports = { ContextBuilder, HISTORY_TURNS, FULL_TURNS, MEMORY_LIMIT };
