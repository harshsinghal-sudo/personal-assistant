// Step 4 (PRD v5.0, Context): the profile, notes and directory stores, and the
// database migration that adds them. Names and ids here are made up.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { ChatStore } = require("../src/main/store");
const { ProfileStore, cleanProfile, profileFromSlack, summarizeProfile, emptyProfile } = require("../src/main/memory/profile");
const { NotesStore, looksSecret } = require("../src/main/memory/notes");
const { DirectoryStore, extractDirectoryEntries } = require("../src/main/memory/directory");
const { suggestWorkArea } = require("../src/main/memory/suggest");
const { MockLanguageModelV3 } = require("ai/test");

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "assistant-test-"));

function stores(now = () => 1_000) {
  const store = new ChatStore(":memory:");
  return {
    store,
    profile: new ProfileStore(store.db, { now }),
    notes: new NotesStore(store.db, { now }),
    directory: new DirectoryStore(store.db, { now }),
  };
}

/** Slack-shaped results, as its MCP server returns them. */
const slackResult = (text) => JSON.stringify({ results: text, pagination_info: "End of results" });
const USERS = slackResult(
  "## Users (2 results)\n### Result 1 of 2\nName: Rahul Mehta\nUser ID: U0TEST0001\nTitle: Product Manager\nEmail: rahul.m@example.com\nTimezone: Asia/Kolkata\n\n---\n\n" +
    "### Result 2 of 2\nName: Rahul Verma\nUser ID: U0TEST0002\nTitle: Engineer\nEmail: rahul.v@example.com\n\n---\n\n"
);
const CHANNELS = slackResult(
  "## Channels (1 results)\n### Result 1 of 1\nName: #kyc-ops\nCreator: Dev Shah (<@U0TEST0003)\nPermalink: [link](https://example.slack.com/archives/C0TEST0001)\nIs Archived: false\n\n---\n\n"
);
const MESSAGES = slackResult(
  "## Messages (1 results)\n### Result 1 of 1\nChannel: #growth (ID: C0TEST0002)\nFrom: Neha Singh <neha@example.in> (ID: U0TEST0004) \nTime: 2026-11-26 18:41:34 IST\nText: \n> <@U0TEST0005|Asha Rao> can you check the penny drop numbers? See <#C0TEST0003|kyc-internal>\n\n---\n\n"
);

test("an older database gains the profile, notes and directory tables and keeps its chats", () => {
  const file = path.join(tempDir(), "assistant.db");
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      role TEXT NOT NULL, text TEXT NOT NULL, steps TEXT, status TEXT NOT NULL DEFAULT 'done', source TEXT, created_at INTEGER NOT NULL);
    INSERT INTO chats VALUES ('c1', 'Old chat', 1, 1);
    PRAGMA user_version = 1;
  `);
  old.close();
  const store = new ChatStore(file);
  assert.equal(store.db.prepare("PRAGMA user_version").get().user_version, 4);
  assert.equal(store.getChat("c1").title, "Old chat");
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
  for (const name of ["profile", "memories", "directory"]) assert.ok(tables.includes(name), name);
  store.close();
});

test("the profile is cleaned on save: limits, channel names, user ids, duplicates", () => {
  const { profile } = stores();
  const saved = profile.save({
    you: { name: "  Asha   Rao ", slackUserId: "u0test0005", title: "PM", timeZone: "Asia/Kolkata", extra: "dropped" },
    workAreas: [
      { name: "KYC", description: "Video KYC and approvals.", terms: ["KYC", "eKYC", "kyc", '"video KYC"', ""] },
      { name: "", terms: ["ignored"] },
    ],
    keyPeople: [{ name: "Priya Shah", note: "my manager", slackId: "not-an-id" }],
    priorityChannels: ["KYC-Ops", "#kyc-ops", "bad channel name!"],
    mutedChannels: "not a list",
    writing: { signOff: "– Asha", tone: "short", samples: ["a", "b", "c", "d"] },
    notes: "x".repeat(900),
  });
  assert.equal(saved.you.name, "Asha Rao");
  assert.equal(saved.you.slackUserId, "U0TEST0005");
  assert.equal("extra" in saved.you, false);
  assert.equal(saved.workAreas.length, 1);
  assert.deepEqual(saved.workAreas[0].terms, ["KYC", "eKYC", '"video KYC"']);
  assert.deepEqual(saved.keyPeople, [{ name: "Priya Shah", note: "my manager" }]);
  assert.deepEqual(saved.priorityChannels, ["#kyc-ops"]);
  assert.deepEqual(saved.mutedChannels, []);
  assert.equal(saved.writing.samples.length, 3);
  assert.equal(saved.notes.length, 500);
  assert.deepEqual(profile.get(), saved);
  assert.throws(() => cleanProfile(null));
});

test("the profile summary reads naturally and is empty for an empty profile", () => {
  assert.equal(summarizeProfile(emptyProfile()), "");
  const summary = summarizeProfile(
    cleanProfile({
      you: { name: "Asha Rao", slackUserId: "U0TEST0005", title: "Product Manager", timeZone: "Asia/Kolkata" },
      workAreas: [{ name: "KYC", description: "Video KYC and approvals.", terms: ["KYC", "VKYC"] }],
      keyPeople: [{ name: "Priya Shah", note: "my manager" }],
      priorityChannels: ["#kyc-ops"],
      writing: { signOff: "– Asha", tone: "short and direct" },
    })
  );
  assert.match(summary, /^Asha Rao \(Slack U0TEST0005\), Product Manager, time zone Asia\/Kolkata\./);
  assert.match(summary, /- KYC: Video KYC and approvals\. Search terms: KYC, VKYC\./);
  assert.match(summary, /Key people: Priya Shah \(my manager\)\./);
  assert.match(summary, /Priority channels: #kyc-ops\./);
  assert.match(summary, /sign-off "– Asha"/);
});

test("Fill from Slack reads name, id, title and time zone, and never email or phone", () => {
  const you = profileFromSlack(
    JSON.stringify({
      result:
        "User ID: U0TEST0005\nUsername: asha.rao\nDisplay Name: Asha\nReal Name: Asha Rao\nTitle: Product Management\nEmail: asha@example.com\nPhone: 9999999999\nTimezone: Asia/Kolkata\n",
    })
  );
  assert.deepEqual(you, { name: "Asha Rao", slackUserId: "U0TEST0005", title: "Product Management", timeZone: "Asia/Kolkata" });
});

test("notes: saved once, refused when they look secret, deleted by number", () => {
  const { notes } = stores();
  const first = notes.add("  Priya Shah is   my manager ", { chatId: "c1" });
  assert.equal(first.ok, true);
  assert.equal(first.note.text, "Priya Shah is my manager");
  assert.equal(first.note.source, "said");
  const again = notes.add("priya shah is my manager");
  assert.equal(again.duplicate, true);
  assert.equal(notes.count(), 1);
  for (const secret of ["my password is hunter2", "key sk-or-v1-abcdefghijklmnopqrstuvwx", "card 4111 1111 1111 1111"]) {
    assert.equal(notes.add(secret).code, "SECRET", secret);
  }
  assert.equal(looksSecret("Escalations go to #kyc-ops"), false);
  assert.equal(notes.add("x").code, "EMPTY");
  assert.equal(notes.add("y".repeat(301)).code, "TOO_LONG");
  assert.equal(notes.remove(first.note.id), true);
  assert.equal(notes.remove(first.note.id), false);
});

test("notes: all go into the prompt while they fit, then the ones that share words with the request", () => {
  let clock = 0;
  const { notes } = stores(() => ++clock);
  notes.add("Escalations for KYC go to #kyc-ops");
  notes.add("Priya Shah is my manager");
  notes.add("Sign off messages as Asha");
  assert.equal(notes.forPrompt("anything").notes.length, 3);
  const tight = notes.forPrompt("send the KYC escalation to the team", { maxChars: 60 });
  assert.deepEqual(tight.notes.map((n) => n.text), ["Escalations for KYC go to #kyc-ops"]);
  assert.equal(tight.left, 2);
});

test("the directory reads people and channels from Slack results, without emails", () => {
  const people = extractDirectoryEntries(USERS);
  assert.deepEqual(people, [
    { kind: "person", id: "U0TEST0001", name: "Rahul Mehta", title: "Product Manager" },
    { kind: "person", id: "U0TEST0002", name: "Rahul Verma", title: "Engineer" },
  ]);
  assert.deepEqual(extractDirectoryEntries(CHANNELS), [
    { kind: "channel", id: "C0TEST0001", name: "#kyc-ops" },
    { kind: "person", id: "U0TEST0003", name: "Dev Shah" },
  ]);
  const fromMessages = extractDirectoryEntries(MESSAGES);
  assert.deepEqual(
    fromMessages.map((e) => [e.kind, e.id, e.name]),
    [
      ["channel", "C0TEST0002", "#growth"],
      ["person", "U0TEST0004", "Neha Singh"],
      ["person", "U0TEST0005", "Asha Rao"],
      ["channel", "C0TEST0003", "#kyc-internal"],
    ]
  );
  assert.doesNotMatch(JSON.stringify([people, fromMessages]), /@example/);
  // A result cut off mid-way still yields what it holds.
  assert.equal(extractDirectoryEntries(MESSAGES.slice(0, 160)).length, 2);
  assert.deepEqual(extractDirectoryEntries("no ids here"), []);
});

test("the directory matches a request's names: whole names first, both people when a first name is shared", () => {
  let clock = 0;
  const { directory } = stores(() => ++clock);
  directory.upsert(extractDirectoryEntries(USERS), "slack");
  directory.upsert(extractDirectoryEntries(CHANNELS), "slack");
  directory.upsert([{ kind: "person", id: "U0TEST0009", name: "Mark Lee" }], "slack");
  assert.deepEqual(directory.stats(), { people: 4, channels: 1 });

  const rahul = directory.match("ping rahul about the deck").map((e) => e.name);
  assert.deepEqual(rahul.sort(), ["Rahul Mehta", "Rahul Verma"]);
  assert.deepEqual(directory.match("tell Rahul Verma in kyc-ops").map((e) => e.name), ["#kyc-ops", "Rahul Verma"]);
  assert.deepEqual(directory.match("post it in #kyc-ops").map((e) => e.name), ["#kyc-ops"]);
  // "mark" is an everyday word, so only the whole name matches.
  assert.deepEqual(directory.match("mark this as done"), []);
  assert.deepEqual(directory.match("ask Mark Lee").map((e) => e.name), ["Mark Lee"]);

  // Seen again: the name updates and a known title is kept.
  directory.upsert([{ kind: "person", id: "U0TEST0001", name: "Rahul M" }], "slack");
  const updated = directory.all().find((e) => e.id === "U0TEST0001");
  assert.equal(updated.name, "Rahul M");
  assert.equal(updated.title, "Product Manager");
  // Bad ids and kinds are skipped.
  assert.equal(directory.upsert([{ kind: "person", id: "not-an-id", name: "X" }, { kind: "bot", id: "B0TEST0001", name: "Y" }], "slack"), 0);
  directory.clear();
  assert.deepEqual(directory.stats(), { people: 0, channels: 0 });
});

test("suggested search terms are cleaned: phrases quoted, duplicates and hashtags dropped", async () => {
  const model = new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            description: "Identity checks during onboarding.",
            terms: ["KYC", "kyc", "video KYC", '"penny drop"', "#onboarding", " "],
          }),
        },
      ],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    }),
  });
  const result = await suggestWorkArea({ model, name: "KYC" });
  assert.equal(result.description, "Identity checks during onboarding.");
  assert.deepEqual(result.terms, ["KYC", '"video KYC"', '"penny drop"', "onboarding"]);
  await assert.rejects(suggestWorkArea({ model, name: "  " }), /Name the work area/);
});
