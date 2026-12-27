// Deciding what to remember (PRD Phase 3 → Memory). After a chat turn ends, one small
// model call reads what the user said and picks what's worth keeping: a lasting fact, a
// decision, something new on their plate, or something that's now done. The reply shows
// each one with Undo.
//
// Only the user's own words count. The assistant's answers can repeat what other people
// wrote in Slack or mail, so the model isn't shown them, and code drops anything that
// doesn't share words with what the user said (`grounded`).

const { generateText } = require("ai");
const { z } = require("zod");
const { parseJsonAnswer } = require("../awake/json");
const { REASONING_HEADER } = require("../brain/model");
const { hideSecrets } = require("./redact");
const { overlap } = require("./matters");
const { calendarLines, clock, dueTime, localTime } = require("../days");

const SAID_MAX_CHARS = 3_000;
const BEFORE_MAX_CHARS = 400;
const MIN_WORDS = 4;
const KNOWN_LIMIT = 60;
const PLATE_LIMIT = 30;
const LIMITS = { facts: 3, moments: 2, matters: 3, done: 5 };

const nullish = (schema) => schema.nullish().catch(null);
const KEEP = z.object({
  facts: nullish(
    z.array(
      z.object({
        text: z.string(),
        kind: nullish(z.string()),
        area: nullish(z.string()),
        replaces: nullish(z.coerce.number().int()),
        until: nullish(z.string()),
      })
    )
  ),
  moments: nullish(z.array(z.object({ text: z.string(), area: nullish(z.string()) }))),
  plate: nullish(
    z.array(
      z.object({
        kind: z.string(),
        what: z.string(),
        who: nullish(z.string()),
        due: nullish(z.string()),
        area: nullish(z.string()),
      })
    )
  ),
  done: nullish(z.array(z.coerce.number().int())),
});

const SYSTEM = [
  "You keep the memory of a personal assistant. Read what the user just said to it and pick what is worth remembering. Most messages have nothing worth keeping: then every list is empty.",
  "facts: things about the user that stay true: who people are to them, how they like things done, routines, their work, their personal life. One short sentence in the user's own voice (\"Priya is my manager\", \"I don't take meetings before 11\"). kind is person, preference, routine, work, life or other. If it makes a known fact out of date, put that fact's number in replaces. If it's only true for a while, put the last day in until.",
  "moments: news, not standing facts: a decision, an approval, a launch, something cancelled or a change of plan they tell you about. Keep these, with the reason if they gave one, as one sentence in the user's voice (\"I decided to go with the cheaper vendor because of the launch date\"). Something still open (they have to do it, or are waiting for it) goes on the plate instead.",
  "plate: what they are now carrying. kind promise = they told someone they would do it; waiting = someone owes them something; todo = something they have to do. what starts with a verb and says what, without the date (\"Send the pricing doc\"). who is the other person. due is the local date and time they gave, or null.",
  "done: numbers of things on their plate that they say are finished or no longer needed.",
  "Never keep: a question they asked, a request to you (\"summarise my emails\", \"draft a reply\", \"remind me at 5\"), small talk, guesses, passwords or keys, or something already known.",
  "area is personal for family, friends, home, health, money or their own time off; otherwise work.",
  "The message may be in English, Hindi or a mix. Write what you keep in English.",
  "Answer with only a JSON object in this shape, dates as YYYY-MM-DDTHH:MM:",
  '{"facts":[{"text":"Priya is my manager","kind":"person","area":"work","replaces":null,"until":null}],"moments":[{"text":"I moved the launch to March because the audit slipped","area":"work"}],"plate":[{"kind":"promise","what":"Send the pricing doc","who":"Ankit","due":"2026-01-09T18:00","area":"work"}],"done":[]}',
].join("\n");

const FILLER = new Set(
  "the and for with that this from will would have has had been was were are not but you your they them their its his her our out into over about user i'm i'll i've me my mine we us is am be to of in on at by it an as or if so do did does done than then when who what which because need needs want wants take takes make makes get gets got".split(
    " "
  )
);

function contentWords(text) {
  return String(text ?? "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => (word.length >= 3 || /^\d+$/.test(word)) && !FILLER.has(word));
}

/** Whether enough of a text's words are the user's own (by their first letters, so plurals match). */
function grounded(text, said, least = 0.34) {
  const stem = (word) => word.slice(0, 5);
  const theirs = new Set(contentWords(said).map(stem));
  const kept = [...new Set(contentWords(text).map(stem))];
  if (!kept.length) return false;
  const shared = kept.filter((word) => theirs.has(word) || [...theirs].some((other) => word.length >= 3 && other.length >= 3 && (word.startsWith(other) || other.startsWith(word))));
  return shared.length > 0 && shared.length / kept.length >= least;
}

const REQUEST = /\b(?:please|pls|plz|(?:can|could|will|would) (?:you|u)|remind me)\b|^\W*(?:(?:ok(?:ay)?|hey|and|also|then|now)\W+)*(?:check|draft|find|list|look|open|read|reply|search|show|summari[sz]e|tell|use|write)\b/i;
const CARRIED = /\b(?:i['’]?(?:ll|ve)|i (?:will|need|must|should|promised|told|said|owe|have)|(?:need|have|has|got|supposed) to|must|waiting|still nothing|owes?|promised|deadline|(?:\p{L}+na|\p{L}+ni) (?:hai|he|h)|hoga)\b/iu;

/** "Can you check…", "please use it": asked of the assistant, so not on the user's own plate. */
function askedOfAssistant(what, said) {
  const parts = said.split(/(?<=[.?!])\s+|\n+/).filter((part) => part.trim());
  const [part = said] = parts.map((text) => ({ text, share: overlap(what, text) })).sort((a, b) => b.share - a.share).map((entry) => entry.text);
  return (REQUEST.test(part) || /\?\s*$/.test(part)) && !CARRIED.test(part);
}

const areaOf = (value) => (value === "personal" ? "personal" : "work");

class Reflector {
  /**
   * @param {{
   *   notes: import("./notes").NotesStore, episodes: import("./episodes").EpisodeStore,
   *   matters: import("./matters").MatterStore, search?: import("./search").MemorySearch | null,
   *   getModel: Function, now?: () => number, timeZone?: () => string, log?: Function,
   * }} options
   */
  constructor({ notes, episodes, matters, search = null, getModel, now = Date.now, timeZone = () => undefined, log = () => {} }) {
    Object.assign(this, { notes, episodes, matters, search, getModel, now, timeZone, log });
  }

  /**
   * Reads what the user said and keeps what's worth it.
   * @param {{ chatId: string, said: string, before?: string,
   *   handled?: { kind: "fact" | "matter" | "reminder", id?: number, text: string }[] }} turn
   *   before: the assistant's last message, so "yes, that one" can be understood.
   *   handled: what the chat's own tools already did for this message. That's settled:
   *   seen as something from before, a to-do just added looks like one that's done.
   * @returns {Promise<{ label: string, state: "done", late: true, note: object }[]>} steps for the reply
   */
  async reflect({ chatId, said, before = "", handled = [] }) {
    const words = hideSecrets(said).slice(0, SAID_MAX_CHARS).trim();
    if (words.split(/\s+/).length < MIN_WORDS) return [];
    const settled = (kind, id) => handled.some((entry) => entry.kind === kind && entry.id === id);
    const known = this.notes.list().filter((note) => !settled("fact", note.id)).slice(0, KNOWN_LIMIT);
    const plate = this.matters.open().filter((m) => !settled("matter", m.id)).slice(0, PLATE_LIMIT);
    const now = this.now();
    const { text } = await generateText({
      model: await this.getModel(),
      maxOutputTokens: 900,
      maxRetries: 1,
      abortSignal: AbortSignal.timeout(30_000),
      headers: { [REASONING_HEADER]: "off" },
      system: SYSTEM,
      prompt: [
        `Now: ${clock(now, this.timeZone())}. Days: ${calendarLines(now, this.timeZone())}.`,
        known.length ? `Known facts:\n${known.map((note) => `[${note.id}] ${note.text}`).join("\n")}` : "Known facts: none.",
        plate.length
          ? `On their plate:\n${plate.map((m) => `[${m.id}] ${m.kind}: ${m.what}${m.who ? ` (${m.who})` : ""}`).join("\n")}`
          : "On their plate: nothing.",
        handled.length ? `Already dealt with for this message, so leave it out: ${handled.map((entry) => entry.text).join("; ")}.` : "",
        before ? `The assistant had just said (only to understand the reply; keep nothing from it):\n${hideSecrets(before).slice(-BEFORE_MAX_CHARS)}` : "",
        `The user said:\n${words}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
    });
    const answer = parseJsonAnswer(text, KEEP);
    if (!answer) throw new Error("The answer wasn't the JSON asked for");
    return this._apply(answer, { chatId, words, known, plate, handled, alone: !before });
  }

  async _apply(answer, { chatId, words, known, plate, handled, alone }) {
    const steps = [];
    const dealtWith = (kinds, text) => handled.find((entry) => kinds.includes(entry.kind) && overlap(entry.text, text) >= 0.6);
    const step = (label, note) => steps.push({ label, state: "done", late: true, note });
    // With nothing else in the prompt than their own words, a looser match is safe: a
    // fact kept from a Hindi message shares few words with it.
    const least = alone ? 0.2 : 0.34;
    for (const fact of (answer.facts ?? []).slice(0, LIMITS.facts)) {
      if (!grounded(fact.text, words, least)) continue;
      const replaces = known.find((note) => note.id === fact.replaces) ?? null;
      const kept = dealtWith(["fact"], fact.text);
      if (kept) {
        if (replaces) this.notes.replace(replaces.id, kept.id);
        continue;
      }
      // The same thing in other words isn't news, unless it corrects the old one.
      const same = replaces ? null : await this.search?.sameFact(fact.text);
      if (same) continue;
      const result = this.notes.add(fact.text, {
        source: "learned",
        chatId,
        kind: fact.kind ?? "other",
        area: areaOf(fact.area),
        expiresAt: localTime(fact.until, { endOfDay: true }),
        replaces: replaces?.id ?? null,
      });
      if (!result.ok || result.duplicate) continue;
      step(replaces ? `Updated: ${result.note.text}` : `Noted: ${result.note.text}`, { action: "remembered", id: result.note.id, text: result.note.text });
    }
    for (const item of (answer.plate ?? []).slice(0, LIMITS.matters)) {
      const what = String(item.what ?? "");
      if (!grounded(`${what} ${item.who ?? ""}`, words, 0.5) || askedOfAssistant(what, words)) continue;
      const dueAt = dueTime(item.due, this.now(), words);
      const there = dealtWith(["matter", "reminder"], what);
      if (there) {
        if (dueAt && there.kind === "matter" && this.matters.get(there.id)?.dueAt === null) this.matters.update(there.id, { dueAt });
        continue;
      }
      const added = this.matters.add({ kind: item.kind, what, who: item.who, area: areaOf(item.area), dueAt, source: "chat" });
      if (!added?.created) continue;
      const matter = this.matters.get(added.id);
      step(`On your plate: ${matter.what}${matter.who ? ` (${matter.who})` : ""}`, { action: "tracked", id: matter.id, text: matter.what });
    }
    for (const id of (answer.done ?? []).slice(0, LIMITS.done)) {
      const matter = plate.find((m) => m.id === id);
      // Closing takes more than a word in common: "the board met" doesn't finish the deck.
      if (!matter || overlap(matter.what, words) < 0.5) continue;
      if (this.matters.finish(id, "You said it's done")) step(`Off your plate: ${matter.what}`, { action: "closed", id, text: matter.what });
    }
    const tracked = [...steps.filter((entry) => entry.note.action === "tracked").map((entry) => entry.note.text), ...handled.map((entry) => entry.text)];
    for (const moment of (answer.moments ?? []).slice(0, LIMITS.moments)) {
      if (!grounded(moment.text, words, least) || tracked.some((what) => overlap(what, moment.text) >= 0.5)) continue;
      const id = this.episodes.addMoment({ text: moment.text, area: areaOf(moment.area), importance: 0.7 });
      if (id) step(`Kept: ${moment.text.slice(0, 160)}`, { action: "kept", id, text: moment.text });
    }
    return steps;
  }
}

module.exports = { Reflector, askedOfAssistant, grounded };
