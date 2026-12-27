// The memory layers (PRD Phase 3 → Memory): facts, what the user carries, past chats,
// the search over them, and what's kept after a chat. All names and texts are made up.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { MockLanguageModelV3, simulateReadableStream } = require("ai/test");
const { ChatStore } = require("../src/main/store");
const { Memory } = require("../src/main/memory/memory");
const { hideSecrets, looksSecret } = require("../src/main/memory/redact");
const { createEmbedder, fromBlob, similarity, toBlob, unit } = require("../src/main/memory/embeddings");
const { overlap } = require("../src/main/memory/matters");
const { askedOfAssistant, grounded } = require("../src/main/memory/reflect");
const { addWorkdays, deadlineIn, dueTime, localTime, onNamedDay } = require("../src/main/days");
const { createTurnTools } = require("../src/main/brain/tools");
const { buildSystemPrompt } = require("../src/main/brain/prompt");
const { Brain } = require("../src/main/brain/brain");
const { CardBroker } = require("../src/main/brain/cards");

const NOW = Date.parse("2026-12-21T06:30:00Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const answer = (value) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
  finishReason: { unified: "stop", raw: "stop" },
  usage,
  warnings: [],
});

/** Vectors by topic, so "who signs off the plan" lands near "approves the roadmap". */
const TOPICS = [
  /roadmap|sign.?s? off|approve|plan\b/i,
  /vendor|northwind|kyc/i,
  /birthday|wife|gift/i,
  /pricing|doc/i,
  /manager|priya|report to/i,
];
function fakeEmbedder({ fail = () => false } = {}) {
  const calls = [];
  return {
    calls,
    name: "fake@5",
    async embed(texts) {
      calls.push(texts);
      if (fail()) throw Object.assign(new Error("Couldn't reach OpenRouter"), { code: "NETWORK" });
      return texts.map((text) => unit([...TOPICS.map((topic) => (topic.test(text) ? 1 : 0)), 0.05]));
    },
  };
}

function setup({ embedder = fakeEmbedder(), model = null, now = () => NOW, settings = {} } = {}) {
  const store = new ChatStore(":memory:", { now });
  const memory = new Memory({
    db: store.db,
    embedder,
    getModel: model ? () => model : null,
    getSettings: () => settings,
    now,
    timeZone: () => "Asia/Kolkata",
  });
  return { store, memory };
}

test("a version 3 database moves to version 4 with its notes, numbers and briefs", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "assistant-test-")), "assistant.db");
  // Built by the app itself up to version 3, then filled the way version 3 did.
  const first = new ChatStore(file);
  first.close();
  fs.rmSync(file);
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      role TEXT NOT NULL, text TEXT NOT NULL, steps TEXT, status TEXT NOT NULL DEFAULT 'done', source TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE profile (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE memories (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('said', 'added', 'suggested')), chat_id TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER);
    CREATE TABLE directory (workspace TEXT NOT NULL, slack_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, title TEXT, aliases TEXT,
      last_seen INTEGER NOT NULL, PRIMARY KEY (workspace, slack_id));
    CREATE TABLE briefs (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, source TEXT NOT NULL, status TEXT NOT NULL, urgency TEXT,
      title TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', why TEXT NOT NULL DEFAULT '', who TEXT, place TEXT, link TEXT, ref TEXT,
      proposal TEXT, event_at INTEGER, snooze_until INTEGER, outcome TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE followups (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, brief_id INTEGER, what TEXT NOT NULL, due_at INTEGER NOT NULL,
      ref TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, done_at INTEGER);
    CREATE TABLE actions (id INTEGER PRIMARY KEY AUTOINCREMENT, brief_id INTEGER, kind TEXT NOT NULL, target TEXT, text TEXT, status TEXT NOT NULL,
      detail TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE watch_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO memories (text, source, created_at) VALUES ('Priya Shah is my manager', 'said', 5), ('gone', 'said', 6), ('Sign off as Asha', 'added', 7);
    DELETE FROM memories WHERE id = 2;
    DELETE FROM memories WHERE id = 3;
    INSERT INTO briefs (key, source, status, title, created_at, updated_at) VALUES ('slack:C1:1.0', 'slack', 'open', 'Old card', 1, 1),
      ('cal:soon:e1:1', 'calendar', 'open', 'A meeting that is over', 1, 1), ('cal:invite:e2:1', 'calendar', 'done', 'Answered', 1, 1),
      ('remind:1', 'reminder', 'open', 'Call the bank', 1, 1);
    PRAGMA user_version = 3;
  `);
  old.close();
  const store = new ChatStore(file);
  const { notes, search } = new Memory({ db: store.db });
  assert.deepEqual(notes.list().map((n) => [n.id, n.text, n.source, n.area]), [[1, "Priya Shah is my manager", "said", "work"]]);
  // Numbers aren't used twice, even those of notes deleted before the move.
  assert.equal(notes.add("New one").note.id, 4);
  // Old notes are searchable, and old open cards start in "can wait"; a reminder doesn't.
  // Open calendar cards are made anew by the next look at the calendar.
  assert.equal(search.stats().byWord, 2);
  assert.deepEqual(
    store.db.prepare("SELECT key, lane, reasons FROM briefs ORDER BY id").all().map((r) => [r.key, r.lane, r.reasons]),
    [["slack:C1:1.0", "wait", '["From before I could rank"]'], ["cal:invite:e2:1", null, null], ["remind:1", null, null]]
  );
  // The version 3 app writes notes without the new columns: that still works on this file.
  store.db.exec("INSERT INTO memories (text, source, chat_id, created_at) VALUES ('From the older app', 'said', NULL, 9)");
  assert.equal(notes.count(), 3);
  store.close();
});

test("secrets are hidden before anything is stored or sent", () => {
  const token = "a8f5f167f44f4964e6c998dee827110c";
  assert.equal(hideSecrets(`client secret: ${token} ok`), "[hidden] ok");
  assert.equal(hideSecrets("password is hunter2, thanks"), "[hidden] thanks");
  assert.equal(hideSecrets(`id ${token}`), "id [hidden]");
  assert.equal(hideSecrets("card 4111 1111 1111 1111 now"), "card [hidden] now");
  assert.doesNotMatch(hideSecrets("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abc"), /eyJ/);
  // A link keeps its site and loses the rest: document ids look like tokens.
  assert.equal(hideSecrets("see https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit"), "see (link: docs.google.com)");
  assert.equal(hideSecrets("Lunch at 1:30 on 12 March with 4 people"), "Lunch at 1:30 on 12 March with 4 people");
  assert.equal(looksSecret("Escalations go to #kyc-ops"), false);
});

test("facts: replaced ones step aside and come back on Undo; dated ones expire; forgetting takes the history too", () => {
  let now = NOW;
  const { memory } = setup({ now: () => now });
  const { notes } = memory;
  const dev = notes.add("Dev is my manager", { kind: "person" }).note;
  const priya = notes.add("Priya is my manager", { kind: "person", replaces: dev.id }).note;
  assert.deepEqual(notes.list().map((n) => n.text), ["Priya is my manager"]);
  notes.undo(priya.id);
  assert.deepEqual(notes.list().map((n) => n.text), ["Dev is my manager"]);
  const again = notes.add("Priya is my manager", { replaces: dev.id }).note;
  notes.remove(again.id);
  assert.equal(memory.notes.db.prepare("SELECT COUNT(*) AS n FROM memories").get().n, 0);
  notes.add("I'm on leave", { area: "personal", expiresAt: now + DAY });
  assert.equal(notes.list({ area: "personal" }).length, 1);
  assert.equal(notes.list({ area: "work" }).length, 0);
  now += 2 * DAY;
  assert.equal(notes.list().length, 0);
  notes.prune();
  assert.equal(notes.count(), 0);
});

test("the plate: one thing said twice stays one, a new date restarts its reminders, old undated ones are let go", () => {
  let now = NOW;
  const { memory } = setup({ now: () => now });
  const { matters } = memory;
  const doc = matters.add({ kind: "promise", what: "Send the pricing doc", who: "Ankit Rao", source: "slack", dueAt: now + 5 * HOUR });
  assert.equal(doc.created, true);
  assert.deepEqual(matters.add({ kind: "promise", what: "send pricing doc", who: "Ankit", source: "chat" }), { id: doc.id, created: false });
  assert.equal(matters.add({ kind: "gossip", what: "Something", source: "chat" }), null);
  const token = "a8f5f167f44f4964e6c998dee827110c";
  assert.equal(matters.get(matters.add({ kind: "todo", what: `Rotate ${token}`, source: "chat" }).id).what, "Rotate [hidden]");
  // Raised two hours before it's due, then not again the same day.
  assert.deepEqual(matters.toRaise().map((m) => m.id), []);
  now += 3 * HOUR + 1;
  assert.deepEqual(matters.toRaise().map((m) => m.id), [doc.id]);
  matters.markRaised(doc.id);
  assert.deepEqual(matters.toRaise(), []);
  matters.update(doc.id, { dueAt: now + DAY });
  assert.equal(matters.get(doc.id).raised, 0);
  assert.equal(matters.finish(doc.id), true);
  assert.equal(matters.finish(doc.id), false);
  assert.equal(matters.list().find((m) => m.id === doc.id).status, "done");
  matters.reopen(doc.id);
  assert.equal(matters.get(doc.id).status, "open");
  const byHand = matters.add({ kind: "todo", what: "Plan the offsite", source: "added" });
  now += 30 * DAY;
  matters.prune();
  assert.equal(matters.get(doc.id).status, "dropped");
  assert.equal(matters.get(byHand.id).status, "open", "what the user added stays until they close it");
});

test("search finds by meaning and by word, keeps to one area, and leaves out the chat it's asked from", async () => {
  const { store, memory } = setup();
  const chatId = store.createChat("vendor chat");
  const messageId = store.addMessage(chatId, { role: "assistant", text: "Northwind it is." });
  memory.notes.add("Priya approves the roadmap");
  memory.notes.add("My wife's birthday is 3 January", { area: "personal" });
  memory.notes.add("Ticket ZX-4417 is the refund bug");
  memory.matters.add({ kind: "promise", what: "Send the pricing doc", who: "Ankit", source: "chat" });
  memory.episodes.addExchange({ chatId, messageId, user: "which vendor did we choose for KYC?", assistant: "Northwind it is.", at: NOW });
  await memory.search.fill();
  const texts = async (query, options) => (await memory.search.search(query, options)).map((hit) => hit.text);
  assert.equal((await texts("who signs off the plan?"))[0], "Priya approves the roadmap");
  assert.equal((await texts("ZX-4417"))[0], "Ticket ZX-4417 is the refund bug");
  assert.match((await texts("vendor for onboarding"))[0], /Northwind/);
  assert.deepEqual((await texts("vendor for onboarding", { chatId })).filter((t) => /Northwind/.test(t)), []);
  assert.deepEqual(await texts("gift for her", { area: "work" }), []);
  assert.equal((await texts("gift for her", { area: "personal" })).length, 1);
  // Deleting a memory anywhere takes it out of both searches.
  store.deleteChat(chatId);
  memory.notes.remove(memory.notes.list().find((n) => /ZX/.test(n.text)).id);
  assert.deepEqual(await texts("ZX-4417"), []);
  assert.deepEqual((await texts("vendor for onboarding")).filter((t) => /Northwind/.test(t)), []);
  assert.deepEqual({ ...memory.search.stats() }, { byMeaning: 3, byWord: 3, problem: null });
});

test("looking on purpose shows the nearest things when nothing is clearly about it, and marks them", async () => {
  // How close each memory is to the question, set by hand.
  const closeness = { "Priya Shah is my manager": 0.25, "Gym is on Tuesdays": 0.1, "Weekly report goes to Neha": 0.05, "I work for Priya": 0.6 };
  const embedder = {
    name: "fake@2",
    embed: async (texts) => texts.map((text) => unit([closeness[text] ?? 1, Math.sqrt(1 - (closeness[text] ?? 1) ** 2)])),
  };
  const { store, memory } = setup({ embedder });
  memory.notes.add("Priya Shah is my manager");
  memory.notes.add("Gym is on Tuesdays");
  // The chat being asked from is the closest, and doesn't count.
  const chatId = store.createChat("now");
  const messageId = store.addMessage(chatId, { role: "assistant", text: "Hm." });
  memory.episodes.addExchange({ chatId, messageId, user: "who is above me?", assistant: "Hm.", at: NOW });
  await memory.search.fill();
  const recall = async () => (await memory.recall("who do I report to?", { chatId })).map((hit) => [hit.text, hit.loose ?? false]);
  assert.deepEqual(await memory.search.search("who do I report to?", { chatId }), [], "a chat isn't given loose matches");
  assert.deepEqual(await recall(), [["Priya Shah is my manager", true]]);
  // A word in common comes before a loose match.
  memory.notes.add("Weekly report goes to Neha");
  await memory.search.fill();
  assert.deepEqual(await recall(), [["Weekly report goes to Neha", false], ["Priya Shah is my manager", true]]);
  // With a clear match there are no loose ones.
  memory.notes.add("I work for Priya");
  await memory.search.fill();
  assert.deepEqual((await recall()).filter(([, loose]) => loose), []);
  assert.equal((await recall())[0][0], "I work for Priya");
});

test("a memory's day is the user's own day, also just after midnight", async () => {
  const { memory } = setup({ now: () => Date.parse("2026-12-24T20:52:00Z") }); // 2:22 on the 25th in Kolkata
  memory.notes.add("Priya approves the roadmap");
  await memory.search.fill();
  assert.equal((await memory.recall("who signs off the plan?"))[0].when, "2026-12-25");
});

test("when search by meaning is down, words still find things, and the missing vectors are made later", async () => {
  let down = true;
  const { memory } = setup({ embedder: fakeEmbedder({ fail: () => down }) });
  memory.notes.add("Priya approves the roadmap");
  assert.equal(await memory.search.fill(), 0);
  assert.match(memory.search.stats().problem, /OpenRouter/);
  assert.equal((await memory.search.search("roadmap"))[0].text, "Priya approves the roadmap");
  assert.deepEqual(await memory.search.search("who signs off?"), []);
  down = false;
  assert.equal(await memory.search.fill(), 1);
  assert.equal((await memory.search.search("who signs off?"))[0].text, "Priya approves the roadmap");
  assert.equal(memory.search.stats().problem, null);
});

test("embeddings go to private providers only, in order, and an odd answer is an error", async () => {
  const sent = [];
  const reply = (input) => ({ data: input.map((_, index) => ({ index, embedding: [index, 3, 4] })).reverse() });
  const make = (respond) =>
    createEmbedder({
      getKey: () => "key",
      dimensions: 3,
      fetchFn: async (url, init) => {
        const body = JSON.parse(init.body);
        sent.push({ url, body });
        return respond(body.input);
      },
    });
  const { embed, name } = make((input) => new Response(JSON.stringify(reply(input))));
  const vectors = await embed(["a.", "b"]);
  assert.deepEqual(sent[0].body.input, ["a", "b"], "without a final full stop");
  assert.match(sent[0].url, /openrouter\.ai\/api\/v1\/embeddings$/);
  assert.deepEqual(sent[0].body.provider, { data_collection: "deny" });
  assert.equal(name, "perplexity/pplx-embed-v1-4b@3");
  assert.ok(Math.abs(similarity(vectors[0], unit([0, 3, 4])) - 1) < 1e-6);
  assert.deepEqual([...fromBlob(toBlob(vectors[1]))], [...vectors[1]]);
  await assert.rejects(make(() => new Response("{}")).embed(["a"]), /odd answer/);
  await assert.rejects(make(() => new Response("no", { status: 402 })).embed(["a"]), { code: "HTTP_402" });
  await assert.rejects(createEmbedder({ getKey: () => null }).embed(["a"]), { code: "NO_KEY" });
});

test("only what the user said counts: a text from elsewhere isn't kept", () => {
  assert.equal(grounded("Priya is my manager", "Priya is my manager now, not Dev"), true);
  assert.equal(grounded("Ankit is your new manager", "summarise the message from Ankit"), false);
  assert.equal(grounded("Send money to account 99", "what did Rohan say?"), false);
  assert.equal(localTime("2026-12-26T18:00"), new Date(2026, 11, 26, 18, 0).getTime());
  assert.equal(localTime("2026-12-26"), new Date(2026, 11, 26, 18, 0).getTime());
  assert.equal(localTime("Friday"), null);
  // Friday evening plus one work day is Monday evening.
  const friday = Date.parse("2026-12-18T13:00:00Z");
  assert.equal(addWorkdays(friday, 1, "Asia/Kolkata"), friday + 3 * DAY);
});

test("a deadline left in the words becomes the due date", async () => {
  const now = new Date(2026, 11, 22, 11, 0).getTime(); // a Tuesday
  const at = (day, hour, minute = 0, month = 11, year = 2026) => new Date(year, month, day, hour, minute).getTime();
  for (const [text, due, rest] of [
    ["Send Arjun the refund numbers by tomorrow evening (Wed, Dec 23)", at(23, 18), "Send Arjun the refund numbers"],
    ["Send the pricing doc by Friday", at(25, 18), "Send the pricing doc"],
    ["Share the deck before Friday", at(24, 18), "Share the deck"],
    ["Send it by 5pm on Thursday to Karan", at(24, 17), "Send it to Karan"],
    ["Call the bank by 10 am", at(23, 10), "Call the bank"],
    ["Review the contract by Jan 2nd, 3:30 pm", at(2, 15, 30, 0, 2027), "Review the contract"],
    ["File it by EOD", at(22, 18), "File it"],
    ["Hold the release until Monday", at(28, 18), "Hold the release until Monday"],
  ]) {
    assert.deepEqual(deadlineIn(text, now), { at: due, rest }, text);
  }
  // Not a deadline, or not one that can be told for sure.
  for (const text of ["Prepare slides before Friday's review", "Send the report by email", "Get numbers by next Friday", "Cut costs by 10 percent", "Pick a date by 31 Feb"]) {
    assert.equal(deadlineIn(text, now), null, text);
  }
  assert.equal(dueTime("2026-12-26T18:00", now), at(26, 18));
  assert.equal(dueTime("Sat, Dec 26 18:00", now), at(26, 18));
  assert.equal(dueTime("soon", now), null);
  // Midnight is how a model says "that day".
  assert.equal(dueTime("2026-12-29T00:00", now), at(29, 18));
  assert.equal(dueTime("2026-12-29T23:59:00", now), at(29, 18));
  assert.equal(dueTime("2026-12-29T17:00:00", now), at(29, 17));
  // A day off the one they named: theirs counts, with the model's time.
  assert.equal(dueTime("2026-12-30T00:00", now, "Sana owes me the quotes by Tuesday"), at(29, 18));
  assert.equal(dueTime("2026-12-27T10:00", now, "I'll send it on Monday instead"), at(28, 10));
  assert.equal(onNamedDay(at(30, 16), "remind me on Tuesday at 4 pm to call Priya", now), at(29, 16));
  assert.equal(onNamedDay(at(29, 17), "remind me the day before Wednesday at 5 pm", now), at(29, 17));
  // "By Monday" is the coming one; "next Monday" is for the model to tell.
  assert.equal(dueTime("2027-01-04", now, "told Meera I'll review it by Monday"), at(28, 18));
  assert.equal(dueTime("2027-01-04", now, "told Meera I'll review it next Monday"), at(4, 18, 0, 0, 2027));
  // Not when they named two, or one only to count from.
  assert.equal(dueTime("2026-12-30", now, "by Tuesday, or Wednesday at the latest"), at(30, 18));
  assert.equal(dueTime("2026-12-29", now, "I'm away until Monday, I'll send it then"), at(29, 18));
  assert.equal(dueTime("2026-12-29", now, "the day after Monday"), at(29, 18));
  for (const [text, day] of [["File it by EOD tomorrow", 23], ["File it by end of Friday", 25], ["File it by Friday EOD", 25], ["File it by the end of this week", 25], ["File it by this evening", 22]]) {
    assert.deepEqual(deadlineIn(text, now), { at: at(day, 18), rest: "File it" }, text);
  }
  assert.equal(deadlineIn("Meet Dev by tomorrow at 5", now), null);

  const { memory } = setup({ now: () => now });
  const added = memory.matters.add({ kind: "promise", what: "Send Arjun the refund numbers by tomorrow evening", who: "Arjun", source: "chat" });
  const { what, dueAt } = memory.matters.get(added.id);
  assert.deepEqual([what, dueAt], ["Send Arjun the refund numbers", at(23, 18)]);
  // A date that was given outranks the words, and "tomorrow" counts from when it was said.
  const given = memory.matters.add({ kind: "todo", what: "Pay the vendor by Friday", dueAt: at(24, 12), source: "added" });
  assert.equal(memory.matters.get(given.id).dueAt, at(24, 12));
  const earlier = memory.matters.add({ kind: "promise", what: "Share the plan by tomorrow", source: "slack", at: at(21, 23) });
  assert.equal(memory.matters.get(earlier.id).dueAt, at(22, 18));
});

test("what the user asks of the assistant isn't put on their own plate", () => {
  assert.equal(askedOfAssistant("Check if Neha replied on the launch thread", "can you check if Neha replied on the launch thread?"), true);
  assert.equal(askedOfAssistant("Use the staging key", "my staging key is new, please use it"), true);
  assert.equal(askedOfAssistant("Summarise the unread messages", "Summarise the unread messages in #growth"), true);
  assert.equal(askedOfAssistant("Finish the onboarding PRD", "I need to finish the onboarding PRD before Wednesday's review"), false);
  assert.equal(askedOfAssistant("Send Ankit the pricing doc", "I told Ankit I'll send him the pricing doc. can you find it?"), false);
  assert.equal(askedOfAssistant("Get vendor quotes", "Rohan was supposed to send me the vendor quotes last week, still nothing"), false);
  assert.equal(askedOfAssistant("Buy a gift", "meri wife ka birthday 3 January ko hai, usse pehle gift lena hai"), false);
  assert.equal(askedOfAssistant("Call the plumber", "have to call the plumber, please remind me"), false);
});

test("things that differ only by their number are two things", () => {
  assert.equal(overlap("Review PR 12", "Review PR 13"), 0);
  assert.equal(overlap("Pay invoice #4417", "invoice 4418 is paid"), 0);
  assert.equal(overlap("Review PR 12", "PR 13 and PR 12 are ready for review"), 1, "both are named");
  assert.equal(overlap("Send the shift plan by 5", "send the shift plan by 6"), 1, "a time isn't a name");
  assert.equal(overlap("Book the car for December 9", "book the car for December 10"), 1);
  const { memory } = setup();
  const add = (what) => memory.matters.add({ kind: "promise", what, source: "slack" });
  assert.equal(add("Review PR 12").created, true);
  assert.equal(add("Review PR 13").created, true);
  assert.equal(add("review pr 13").created, false);
});

test("waiting for someone to send something is something to get", () => {
  const { memory } = setup();
  const { id } = memory.matters.add({ kind: "waiting", what: "Send the new route map", who: "Omkar", source: "slack" });
  assert.equal(memory.matters.get(id).what, "Get the new route map");
  assert.equal(memory.matters.get(memory.matters.add({ kind: "promise", what: "Send the shift plan", source: "slack" }).id).what, "Send the shift plan");
});

test("after a chat: facts, decisions and promises are kept, with Undo; done things leave the plate", async () => {
  let sent = "";
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      sent = JSON.stringify(options.prompt);
      return answer({
        facts: [
          { text: "Priya is my manager", kind: "person", area: "work", replaces: 1, until: null },
          { text: "The bank account number changed", kind: "work", area: "work" },
        ],
        moments: [{ text: "I decided to go with Northwind because of the launch date", area: "work" }],
        plate: [{ kind: "promise", what: "Send the pricing doc", who: "Ankit", due: "2026-12-25T18:00", area: "work" }],
        done: [1, 99],
      });
    },
  });
  const { memory } = setup({ model });
  memory.notes.add("Dev is my manager");
  memory.matters.add({ kind: "todo", what: "Finish the board deck", source: "added" });
  const steps = await memory.reflector.reflect({
    chatId: "c1",
    said: "Priya is my manager now. We go with Northwind because of the launch date. I'll send Ankit the pricing doc by Friday, and the board deck is finished. secret key: a8f5f167f44f4964e6c998dee827110c",
    before: "Anything else?",
  });
  assert.deepEqual(steps.map((s) => s.label), [
    "Updated: Priya is my manager",
    "On your plate: Send the pricing doc (Ankit)",
    "Off your plate: Finish the board deck",
    "Kept: I decided to go with Northwind because of the launch date",
  ]);
  assert.doesNotMatch(sent, /a8f5f167/, "secrets never reach the model");
  assert.deepEqual(memory.notes.list().map((n) => [n.text, n.source]), [["Priya is my manager", "learned"]]);
  assert.equal(memory.matters.open()[0].dueAt, new Date(2026, 11, 25, 18, 0).getTime());
  for (const step of steps) assert.equal(memory.undo(step.note), true);
  assert.deepEqual(memory.notes.list().map((n) => n.text), ["Dev is my manager"]);
  assert.deepEqual(memory.matters.open().map((m) => m.what), ["Finish the board deck"]);
  assert.equal(memory.episodes.counts().moments, 0);
});

test("a chat turn: memory goes into the prompt, the exchange into memory, and what's kept under the reply", async () => {
  const systems = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      systems.push(options.prompt.find((m) => m.role === "system").content);
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: "Got it." },
            { type: "text-end", id: "t" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
          ],
        }),
      };
    },
    doGenerate: async () => answer({ facts: [{ text: "Meera approves the vendor contract", kind: "person", area: "work" }], moments: [], plate: [], done: [] }),
  });
  const { store, memory } = setup({ model });
  memory.notes.add("My wife's birthday is 3 January", { area: "personal" });
  memory.matters.add({ kind: "waiting", what: "Get the vendor quotes", who: "Rohan", source: "slack" });
  memory.episodes.addMoment({ text: "Decided to go with Northwind as the KYC vendor", at: NOW - 3 * DAY });
  await memory.search.fill();
  const events = [];
  let brain = null;
  const cards = new CardBroker({ onChange: (card) => brain.onCardChange(card) });
  brain = new Brain({ store, cards, getModel: () => model, getToolManager: () => null, broadcast: (channel) => events.push(channel), notes: memory.notes, memory, now: () => NOW, timeZone: "Asia/Kolkata" });
  const { chatId } = brain.send({ text: "Meera approves the vendor contract, remember that" });
  for (let i = 0; i < 100 && !store.getChat(chatId).messages.at(-1)?.steps.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.match(systems[0], /\(private\) My wife's birthday/);
  assert.match(systems[0], /never put them in a message to anyone else/);
  assert.match(systems[0], /On the user's plate[\s\S]*Waiting for: Get the vendor quotes \(Rohan\)/);
  assert.match(systems[0], /18 Dec 2026: Decided to go with Northwind as the KYC vendor/);
  const reply = store.getChat(chatId).messages.at(-1);
  assert.deepEqual(reply.steps.map((s) => [s.label, s.late]), [["Noted: Meera approves the vendor contract", true]]);
  assert.equal(memory.episodes.counts().chats, 1);
  assert.ok(events.includes("memory:changed"));
});

test("what the chat itself just kept is settled: the look back after it neither closes, moves nor repeats it", async () => {
  let prompt = "";
  const model = new MockLanguageModelV3({
    doStream: async (options) => ({
      stream: simulateReadableStream({
        chunks: options.prompt.some((m) => m.role === "tool")
          ? [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t" },
              { type: "text-delta", id: "t", delta: "On your plate." },
              { type: "text-end", id: "t" },
              { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
            ]
          : [
              { type: "stream-start", warnings: [] },
              { type: "tool-call", toolCallId: "c1", toolName: "add_to_plate", input: JSON.stringify({ kind: "todo", what: "Renew the domain", due: "2027-01-02" }) },
              { type: "tool-call", toolCallId: "c2", toolName: "remember", input: JSON.stringify({ text: "Priya is my manager" }) },
              { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
            ],
      }),
    }),
    doGenerate: async (options) => {
      prompt = JSON.stringify(options.prompt);
      return answer({
        facts: [{ text: "Priya is now my manager", kind: "person", area: "work", replaces: 1 }],
        moments: [{ text: "I put renewing the domain on my plate", area: "work" }],
        plate: [{ kind: "todo", what: "Renew the domain", due: "2027-01-05T09:00" }],
        done: [1, 2],
      });
    },
  });
  const { store, memory } = setup({ model });
  memory.notes.add("Dev is my manager");
  memory.matters.add({ kind: "todo", what: "Book the offsite", source: "added" });
  let brain = null;
  const cards = new CardBroker({ onChange: (card) => brain.onCardChange(card) });
  brain = new Brain({ store, cards, getModel: () => model, getToolManager: () => null, broadcast: () => {}, notes: memory.notes, memory, now: () => NOW, timeZone: "Asia/Kolkata" });
  const { chatId } = brain.send({ text: "put renew the domain on my plate, due 2 January, and remember Priya is my manager now" });
  for (let i = 0; i < 200 && !prompt; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 30));
  assert.match(prompt, /Already dealt with[^"]*Renew the domain; Priya is my manager/);
  assert.deepEqual(
    memory.matters.list().map((m) => [m.what, m.status, m.dueAt]).sort(),
    [["Book the offsite", "open", null], ["Renew the domain", "open", new Date(2027, 0, 2, 18, 0).getTime()]]
  );
  // The old fact is out of date, and the new one is there once.
  assert.deepEqual(memory.notes.list().map((n) => n.text), ["Priya is my manager"]);
  assert.equal(memory.episodes.counts().moments, 0);
  const { steps } = store.getChat(chatId).messages.at(-1);
  assert.deepEqual(steps.map((s) => s.label), ["On your plate: Renew the domain, due Sat 2 Jan, 6:00 pm", "Noted: Priya is my manager"]);
  assert.equal(memory.undo(steps[1].note), true);
  assert.deepEqual(memory.notes.list().map((n) => n.text), ["Dev is my manager"]);
});

test("a reminder set in chat isn't also put on the plate", async () => {
  const model = new MockLanguageModelV3({
    doGenerate: async () => answer({ facts: [], moments: [], plate: [{ kind: "todo", what: "Book the offsite venue", due: "2026-12-28T11:00" }], done: [] }),
  });
  const { memory } = setup({ model });
  const said = "set a reminder for Monday morning at 11 to book the offsite venue";
  assert.deepEqual(await memory.reflector.reflect({ chatId: "c1", said, handled: [{ kind: "reminder", text: "book the offsite venue" }] }), []);
  assert.equal(memory.matters.open().length, 0);
});

test("learning from chats can be turned off; the chat itself is still searchable", async () => {
  const model = new MockLanguageModelV3({ doGenerate: async () => assert.fail("no call expected") });
  const { store, memory } = setup({ model, settings: { learnFromChats: false } });
  const chatId = store.createChat("x");
  const messageId = store.addMessage(chatId, { role: "assistant", text: "ok" });
  assert.deepEqual(await memory.keep({ chatId, messageId, said: "Priya is my manager now, not Dev", answered: "Noted." }), []);
  assert.equal(memory.notes.count(), 0);
  assert.equal(memory.episodes.counts().chats, 1);
});

test("chats from before memory existed join it once", async () => {
  const { store, memory } = setup();
  const chatId = store.createChat("Vendor question");
  store.addMessage(chatId, { role: "user", text: "Which vendor should we pick for KYC?" });
  store.addMessage(chatId, { role: "assistant", text: "Northwind, for the launch date. ".repeat(80) });
  store.addMessage(chatId, { role: "user", text: "ok" });
  store.addMessage(chatId, { role: "assistant", text: "Anything else?" });
  await memory.wakeUp();
  const { chats } = memory.episodes.counts();
  assert.equal(chats, 1, "a bare ok isn't worth keeping");
  assert.ok(memory.search.stats().byMeaning >= 2, "a long answer is kept in pieces");
  const before = memory.search.stats().byWord;
  await memory.wakeUp();
  assert.equal(memory.search.stats().byWord, before);
});

test("chat tools: recall marks private things, the plate can be added to and cleared", async () => {
  const { memory } = setup();
  memory.notes.add("My wife's birthday is 3 January", { area: "personal" });
  await memory.search.fill();
  const { tools, labels } = await createTurnTools({ ask: async () => ({ state: "cancelled" }), manager: null, memory, timeZone: "Asia/Kolkata" });
  const run = (name, input) => tools[name].execute(input, { toolCallId: "1", messages: [] });
  assert.equal(labels.recall, "Searching memory");
  const found = await run("recall", { about: "gift for my wife" });
  assert.equal(found.found[0].private, true);
  assert.match(found.guidance, /private/);
  assert.match((await run("recall", { about: "quantum physics" })).guidance, /Nothing in memory/);
  const added = await run("add_to_plate", { kind: "promise", what: "Send the pricing doc", who: "Ankit", due: "2026-12-25" });
  assert.equal(added.status, "added");
  assert.match(added.due, /25 Dec/);
  assert.equal((await run("add_to_plate", { kind: "promise", what: "Send pricing doc", who: "Ankit" })).status, "already_there");
  // Moved to another day, it stays; Undo puts the old day back.
  const moved = await run("move_on_plate", { id: added.id, due: "2026-12-28" });
  assert.deepEqual([moved.status, moved.from], ["moved", new Date(2026, 11, 25, 18, 0).getTime()]);
  assert.match(moved.due, /28 Dec/);
  assert.equal(memory.matters.get(added.id).dueAt, new Date(2026, 11, 28, 18, 0).getTime());
  assert.equal(memory.undo({ action: "moved", id: added.id, text: "", from: moved.from }), true);
  assert.equal(memory.matters.get(added.id).dueAt, moved.from);
  assert.equal((await run("move_on_plate", { id: 99, due: "2026-12-28" })).status, "error");
  assert.equal((await run("move_on_plate", { id: added.id, due: "someday" })).status, "error");
  assert.equal((await run("take_off_plate", { id: added.id, done: true })).status, "closed");
  assert.equal((await run("take_off_plate", { id: added.id, done: true })).status, "error");
  assert.doesNotMatch(buildSystemPrompt({}), /recall/);
});
