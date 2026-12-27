// What matters to the user (PRD Phase 3 → Importance): how a message is scored, how the
// score is explained, how it learns from what they do, and the short list.

const test = require("node:test");
const assert = require("node:assert/strict");
const { MockLanguageModelV3 } = require("ai/test");
const { ChatStore } = require("../src/main/store");
const { Memory } = require("../src/main/memory/memory");
const { WEIGHTS, featuresOf, habitValue, reasonsFor, scoreOf, strictness, weightsFor } = require("../src/main/importance/features");
const { Importance } = require("../src/main/importance/importance");
const { readItems } = require("../src/main/importance/read");
const { arrange } = require("../src/main/awake/shelf");
const { quoted, trackCommitments } = require("../src/main/awake/commitments");
const { countAnswers, learnFromHistory } = require("../src/main/importance/history");

const TZ = "Asia/Kolkata";
// Monday 21 December 2026, 12:00 in Kolkata.
const NOW = Date.parse("2026-12-21T06:30:00Z");
const H = 60 * 60_000;

const PLAIN = { ask: "none", onYou: 0, ifIgnored: 0, by: "none", plate: null, open: null, settles: false, gist: "" };
const REVIEW = { ...PLAIN, ask: "do", onYou: 3, ifIgnored: 2, by: "today", gist: "Rakesh wants the KYC doc reviewed today" };
const QUESTION = { ...PLAIN, ask: "answer", onYou: 3, ifIgnored: 1, gist: "Rakesh asks which copy to use" };

let n = 0;
function dm({ who = "Rakesh Gupta", whoId = "U0RAKESH01", text = "hi", at = NOW, group = `slack:D${whoId}`, about = {}, ...rest } = {}) {
  return { key: `slack:D${whoId}:${++n}`, source: "slack", kind: "dm", who, whoId, place: "DM", at, text, ref: { group }, about: { groupDm: false, named: false, othersTagged: 0, bot: false, othersReplied: false, placeId: null, ...about }, ...rest };
}
function mention({ place = "#kyc", placeId = "C0KYC", about = {}, ...rest } = {}) {
  return { ...dm(rest), kind: "mention", place, about: { groupDm: false, named: true, othersTagged: 0, bot: false, othersReplied: false, placeId, ...about } };
}

function setup({ profile = {}, model = null } = {}) {
  const store = new ChatStore(":memory:");
  let now = NOW;
  const clock = () => now;
  const memory = new Memory({ db: store.db, now: clock, timeZone: () => TZ });
  const about = { keyPeople: [], priorityChannels: [], workAreas: [], ...profile };
  const importance = new Importance({ db: store.db, profile: { get: () => about, summary: () => "" }, memory, now: clock, timeZone: () => TZ });
  return { importance, memory, model, db: store.db, advance: (ms) => (now += ms) };
}

test("scores: a real ask beats chatter, a crowd or a bot counts against it, and each number is explained", () => {
  const { importance } = setup();
  const lane = (item, reading) => importance.verdict(item, reading).lane;
  assert.equal(lane(dm(), REVIEW), "needs");
  assert.equal(lane(dm(), QUESTION), "needs");
  assert.equal(lane(dm({ text: "ok thanks" }), { ...PLAIN }), "skip");
  assert.equal(lane(mention(), QUESTION), "needs");
  assert.equal(lane(mention({ about: { othersTagged: 4 } }), { ...QUESTION, onYou: 1 }), "wait");
  assert.equal(lane(mention({ about: { bot: true } }), { ...PLAIN, ask: "fyi", onYou: 1 }), "skip");
  assert.equal(lane(dm({ text: "lunch?" }), { ...PLAIN, ask: "answer", onYou: 2, by: "now" }), "wait", "being asked now isn't enough when nothing depends on it");
  assert.deepEqual(importance.verdict(dm(), REVIEW).reasons, ["Asks you to do something", "Someone is stuck without you", "Wanted today"]);
  assert.deepEqual(importance.verdict(dm({ text: "fyi" }), { ...PLAIN, ask: "fyi" }).reasons, ["Nothing asked of you"]);
  // Without a reading, code alone puts nothing on the short list.
  assert.equal(lane(dm(), null), "wait");
  assert.equal(lane(mention(), null), "wait");
});

test("an interruption needs real harm, or a key person stuck right now", () => {
  const { importance } = setup({ profile: { keyPeople: [{ name: "Meera Nair", slackId: "U0MEERA001" }] } });
  const lane = (item, reading) => importance.verdict(item, reading).lane;
  assert.equal(lane(dm(), { ...REVIEW, by: "now", ifIgnored: 3 }), "now");
  assert.equal(lane(dm(), { ...REVIEW, by: "now" }), "needs", "blocked work can wait for them to look");
  assert.equal(lane(dm({ who: "Meera Nair", whoId: "U0MEERA001" }), { ...REVIEW, by: "now" }), "now");
  assert.equal(lane(dm(), { ...REVIEW, by: "today", ifIgnored: 3 }), "needs");
  // Even learned to be quiet, it never hides harm that's aimed at them.
  importance.store.saveShifts(Object.fromEntries(Object.keys(WEIGHTS).map((name) => [name, -1.5])));
  const verdict = importance.verdict(dm(), { ...REVIEW, by: "now", ifIgnored: 3 });
  assert.ok(verdict.score < 0.5);
  assert.equal(verdict.lane, "needs");
});

test("weights: learning is limited, and can't switch off what makes something matter", () => {
  const all = weightsFor(Object.fromEntries(Object.keys(WEIGHTS).map((name) => [name, -99])));
  assert.ok(all.ifIgnored >= WEIGHTS.ifIgnored * 0.3 - 1e-9);
  assert.ok(all.decide > 0);
  assert.equal(all.person, WEIGHTS.person - 1.5);
  assert.equal(weightsFor({ person: 99 }).person, WEIGHTS.person + 1.5);
  assert.equal(habitValue(0.5, 0.5), 0);
  assert.ok(habitValue(0.95, 0.5) > 0.9 && habitValue(0.05, 0.5) < -0.9);
  const features = featuresOf(mention({ text: "aadhaar retry question", place: "#kyc" }), QUESTION, { areaTerms: ["Aadhaar"], priorityChannels: ["#KYC"] });
  assert.equal(features.area, 1);
  assert.equal(features.priorityPlace, 1);
  assert.ok(scoreOf(features) > scoreOf({ ...features, area: 0, priorityPlace: 0 }));
  assert.deepEqual(reasonsFor({ bias: 1, bot: 1 }, WEIGHTS, { who: "Bot" }, null, { up: false }), ["Automatic message"]);
});

test("it learns who the user answers: the same question ranks up for one person and down for another", () => {
  const { importance, advance } = setup();
  const maybe = { ...QUESTION, onYou: 2, ifIgnored: 1 };
  const from = (name, id) => ({ who: name, whoId: id, group: `slack:D${id}` });
  const before = importance.verdict(dm(from("Asha", "UASHA")), maybe).score;
  assert.equal(importance.verdict(dm(from("Vik", "UVIK")), maybe).score, before);
  for (let i = 0; i < 12; i++) {
    for (const [name, id, answers] of [["Asha", "UASHA", true], ["Vik", "UVIK", false]]) {
      const item = dm(from(name, id));
      importance.remember(item, importance.verdict(item, maybe));
      if (answers) importance.answered([{ group: item.ref.group, at: item.at + 1 }]);
    }
    advance(H);
  }
  advance(3 * 24 * H);
  importance.settleUntouched();
  const asha = importance.verdict(dm(from("Asha", "UASHA")), maybe);
  const vik = importance.verdict(dm(from("Vik", "UVIK")), maybe);
  assert.ok(asha.score > before + 0.1, `${asha.score} vs ${before}`);
  assert.ok(vik.score < before - 0.1, `${vik.score} vs ${before}`);
  assert.equal(asha.lane, "needs");
  assert.equal(vik.lane, "wait");
  assert.ok(asha.reasons.includes("You usually answer Asha"));
  assert.ok(vik.reasons.includes("You rarely answer Vik"));
  const { people } = importance.overview();
  assert.deepEqual(people.often.map((p) => p.name), ["Asha"]);
  assert.deepEqual(people.rarely.map((p) => p.name), ["Vik"]);
});

test("someone who answers little gets a stricter list, and one who answers a lot a looser one", () => {
  assert.equal(strictness(0.4, 500), 0);
  assert.ok(strictness(0.1, 0) === 0, "nothing known, nothing moved");
  assert.ok(strictness(0.2, 5) > strictness(0.2, 200), "it takes some evidence");
  assert.ok(strictness(0.2, 200) < -0.4 && strictness(0.6, 200) > 0.2);
  assert.ok(strictness(0.001, 1e6) >= -0.8 && strictness(0.999, 1e6) <= 0.3);

  const lanes = (share) => {
    const { importance } = setup();
    for (let i = 0; i < 100; i++) importance.store.addHabit("person", `U${i % 20}`, { asked: 1, answered: share });
    const lane = (item, reading) => importance.verdict(item, reading).lane;
    const usual = importance.overview().usual;
    assert.equal(usual.asked, 100);
    return [lane(dm(), QUESTION), lane(dm(), REVIEW), lane(mention(), { ...REVIEW, by: "now", ifIgnored: 3 })];
  };
  assert.deepEqual(lanes(0.6), ["needs", "needs", "now"]);
  // The small question waits; the review and the emergency don't.
  assert.deepEqual(lanes(0.1), ["wait", "needs", "now"]);
});

test("asking again counts only when something is asked", () => {
  const { importance, advance } = setup();
  const first = dm();
  importance.remember(first, importance.verdict(first, QUESTION));
  advance(3 * H);
  const later = { at: NOW + 3 * H };
  assert.equal(importance.verdict(dm(later), QUESTION).features.chasing, 1);
  assert.equal(importance.verdict(dm({ ...later, text: "fyi" }), { ...PLAIN, ask: "fyi", onYou: 2 }).features.chasing, undefined);
});

test("what the user says counts more than what they do, and only the numbers are kept", () => {
  const { importance, db } = setup();
  const lunch = { ...PLAIN, ask: "answer", onYou: 2, by: "now" };
  const item = dm({ text: "secret plan: lunch at 1?" });
  const first = importance.verdict(item, lunch);
  assert.equal(first.lane, "wait");
  importance.remember(item, first);
  assert.equal(importance.learn(item.key, 0, "untouched"), true);
  assert.equal(importance.learn(item.key, 1, "acted"), false, "one outcome per item");
  assert.equal(importance.learn(item.key, 1, "told"), true, "unless they say so themselves");
  assert.equal(importance.learn(item.key, 1, "told"), false, "saying it twice changes nothing");
  const told = importance.verdict(dm({ text: "coffee?" }), lunch).score;
  assert.ok(told > first.score + 0.1, `${told} vs ${first.score}`);
  assert.equal(importance.learn("nothing", 1, "told"), false);
  assert.equal(importance.overview().corrections, 1);
  // Not the message, nor its gist.
  const stored = JSON.stringify([db.prepare("SELECT * FROM signals").all(), db.prepare("SELECT * FROM habits").all(), db.prepare("SELECT * FROM watch_state").all()]);
  assert.doesNotMatch(stored, /lunch|secret|coffee/);
});

test("learning settles: many corrections one way move it far enough, and not without end", () => {
  const { importance } = setup();
  for (let i = 0; i < 200; i++) {
    const item = mention({ whoId: `U${i % 7}`, about: { othersTagged: 2 } });
    importance.remember(item, importance.verdict(item, { ...REVIEW, onYou: 1, ifIgnored: 1 }));
    importance.learn(item.key, 0, "told");
  }
  const crowd = importance.verdict(mention({ whoId: "UNEW", about: { othersTagged: 2 } }), { ...REVIEW, onYou: 1, ifIgnored: 1 });
  assert.equal(crowd.lane, "wait");
  // A direct, serious ask still gets through.
  assert.equal(importance.verdict(dm({ whoId: "UOTHER" }), { ...REVIEW, ifIgnored: 3 }).lane, "needs");
  for (const shift of Object.values(importance.store.shifts())) assert.ok(Math.abs(shift) <= 1.5);
});

test("rules: always show, or less from, a person or a channel; a person's rule wins", () => {
  const { importance } = setup();
  const lane = (item, reading) => importance.verdict(item, reading).lane;
  const { store } = importance;
  assert.equal(store.setRule({ effect: "hide", kind: "place", value: "C0KYC", name: "#kyc" }), true);
  assert.equal(lane(mention(), REVIEW), "wait");
  assert.deepEqual(importance.verdict(mention(), REVIEW).reasons[0], "You asked for less from #kyc");
  store.setRule({ effect: "show", kind: "person", value: "U0RAKESH01", name: "Rakesh" });
  assert.equal(lane(mention(), REVIEW), "needs");
  assert.equal(lane(dm({ text: "fyi" }), { ...PLAIN, ask: "fyi" }), "needs");
  assert.equal(lane(dm({ text: "👍" }), PLAIN), "skip", "not even thanks and emoji");
  store.setRule({ effect: "hide", kind: "person", value: "U0RAKESH01", name: "Rakesh" });
  assert.equal(store.rules().length, 2, "a new rule replaces the old one");
  assert.equal(lane(dm(), REVIEW), "wait");
  assert.equal(store.setRule({ effect: "delete", kind: "person", value: "x", name: "x" }), false);
  assert.equal(store.removeRule(store.rules()[0].id), true);
});

test("a message counts as moving something on the plate only when it's really about it", () => {
  const { importance, memory } = setup();
  const { id } = memory.matters.add({ kind: "waiting", what: "Get the vendor contract from Legal", who: "Rohan", whoId: "UROHAN", source: "slack" });
  const reading = { ...QUESTION, plate: id };
  const about = importance.verdict(dm({ text: "the vendor contract is cleared, sign page 4?" }), { ...reading, gist: "Sign the vendor contract" });
  assert.equal(about.matterId, id);
  assert.ok(about.reasons.some((reason) => reason === "Moves “Get the vendor contract from Legal”"));
  const other = importance.verdict(dm({ text: "blocked on the rejection reasons" }), { ...reading, gist: "Omar is blocked on rejection reasons" });
  assert.equal(other.matterId, null, "a wrong link from the model is dropped");
  assert.equal(importance.verdict(dm({ whoId: "UROHAN", text: "done!" }), { ...reading, gist: "Rohan says it's done" }).matterId, id, "the person it's waited on counts");
});

test("a reading goes to the message it quotes, so one the model skips shifts nothing", async () => {
  const items = ["@you customers in Indore haven't got parcels for 3 days", "thanks a lot, that helped", "👍", "can you check?", "can you check?"].map((text) => dm({ text }));
  const read = async (entries) => {
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({ content: [{ type: "text", text: JSON.stringify({ items: entries }) }], finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } }, warnings: [] }),
    });
    const readings = await readItems({ model, items, now: NOW, timeZone: TZ });
    return Object.fromEntries([...readings].map(([index, reading]) => [index, reading.gist]));
  };
  // It skipped the first message and numbered on: the thank-you's reading stays with the thank-you.
  assert.deepEqual(await read([{ n: 1, said: "thanks a lot, that", ask: "none", gist: "thanks" }, { n: 3, said: "👍", ask: "none", gist: "thumbs up" }]), { 1: "thanks", 2: "thumbs up" }, "the first is unread, not harmless");
  // The same words twice: the number says which, else the one that has no reading yet.
  assert.deepEqual(await read([{ n: 5, said: "can you check", gist: "second" }, { n: 1, said: "can you check", gist: "first" }]), { 3: "first", 4: "second" });
  // No quotes at all: the numbers count only when none was skipped.
  const bare = items.map((_, index) => ({ n: index + 1, gist: `g${index}` }));
  assert.deepEqual(await read(bare), { 0: "g0", 1: "g1", 2: "g2", 3: "g3", 4: "g4" });
  assert.deepEqual(await read(bare.slice(0, 2)), {});
});

test("when the model fails, the items come back unread instead of urgent", async () => {
  const { importance } = setup();
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      throw new Error("overloaded");
    },
  });
  const { verdicts, unread } = await importance.rank({ model, items: [dm(), mention()] });
  assert.deepEqual(unread, [0, 1]);
  assert.deepEqual(verdicts.map((v) => v.lane), ["wait", "wait"]);
});

test("invitations: a small meeting soon needs an answer, one more repeating meeting can wait", () => {
  const { importance } = setup({ profile: { keyPeople: [{ name: "Meera Nair" }] } });
  const invite = (about, who = "Dev", inHours = 5) => importance.invite({ source: "calendar", kind: "invite", who, at: NOW + inHours * H, about });
  assert.equal(invite({ guests: 1, small: true }).lane, "needs");
  assert.equal(invite({ guests: 6, recurring: true }).lane, "wait");
  assert.equal(invite({ guests: 40, big: true }).lane, "wait");
  assert.equal(invite({ guests: 6 }, "Meera Nair", 40).lane, "needs", "a key person's");
});

test("the short list: reminders first, then the most pressing; the rest queue behind it", () => {
  const brief = (id, extra) => ({ id, status: "open", source: "slack", lane: "needs", urgency: "later", score: 0.6, createdAt: NOW - id, ...extra });
  const { top, next, waiting, later, done, digest } = arrange(
    [
      brief(1, { score: 0.9 }),
      brief(2, { score: 0.6, urgency: "today" }),
      brief(3, { score: 0.6, lane: "now", urgency: "now" }),
      brief(4, { source: "reminder", score: null, eventAt: NOW }),
      brief(5, { source: "plate", score: null, lane: "now", urgency: "now", ref: { dueAt: NOW + H } }),
      brief(6, { lane: "wait", score: 0.3 }),
      brief(7, { source: "digest", lane: null }),
      brief(8, { status: "snoozed", snoozeUntil: NOW + H }),
      brief(9, { status: "done" }),
      brief(10, { status: "skipped" }),
    ],
    { max: 4, now: NOW }
  );
  assert.deepEqual(top.map((b) => b.id), [4, 5, 3, 1]);
  assert.deepEqual(next.map((b) => b.id), [2]);
  assert.deepEqual(waiting.map((b) => b.id), [6]);
  assert.deepEqual([later, done].map((list) => list.map((b) => b.id)), [[8], [9]]);
  assert.equal(digest.id, 7);
});

test("promises are read only from what the user wrote; vague dates, wrong numbers and secrets are left out", async () => {
  const { memory, db } = setup();
  let prompt = null;
  const message = (text, extra = {}) => ({ channelId: "D1", channelName: "DM", isDm: true, isGroupDm: false, participants: [{ name: "Karan Shah", id: "UKARAN" }, { name: "Jai", id: "UME" }], fromId: "UME", fromName: "Jai", ts: String(NOW / 1000 - 60), threadTs: null, permalink: "https://x.slack.com/1", text, ...extra });
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      prompt = JSON.stringify(options.prompt);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              messages: [
                { said: "I'll send the limits doc", kind: "promise", what: "Send the limits doc", who: "someone", due: "2019-01-01T10:00", done: [999] },
                { said: "can you share the limits doc?", kind: "promise", what: "Share the limits doc", who: "Karan" },
                { said: "", kind: "promise", what: "Made up" },
                { said: "I'll send the limits doc", kind: "gossip", what: "Not a kind" },
                { said: "I'll send the limits doc", kind: "none", what: null, done: "nothing" },
              ],
            }),
          },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
        warnings: [],
      };
    },
  });
  const result = await trackCommitments({
    model,
    messages: [message("I'll send the limits doc, password: hunter2secret99"), message("ok")],
    me: "UME",
    matters: memory.matters,
    before: () => "Karan: can you share the limits doc?",
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(result.added.length, 1);
  const [matter] = memory.matters.open();
  assert.deepEqual({ what: matter.what, who: matter.who, dueAt: matter.dueAt }, { what: "Send the limits doc", who: "Karan Shah", dueAt: null }, "who it went to is known; a date in the past is dropped");
  assert.match(prompt, /to Karan Shah \(DM\)/);
  assert.match(prompt, /can you share the limits doc/);
  assert.doesNotMatch(prompt, /hunter2secret99/);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM matters").all()), /hunter2/);
  // Many at once are read in small groups, so none is skimmed over.
  let calls = 0;
  const reader = new MockLanguageModelV3({
    doGenerate: async (options) => {
      calls++;
      const said = [...JSON.stringify(options.prompt).matchAll(/they wrote: (I'll send report \d+ today)/g)].map((m) => m[1]);
      assert.ok(said.length <= 5);
      return { content: [{ type: "text", text: JSON.stringify({ messages: said.map((words) => ({ said: words, kind: "promise", what: words.replace("I'll send", "Send").replace(" today", "") })) }) }], finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } }, warnings: [] };
    },
  });
  const many = Array.from({ length: 12 }, (_, i) => message(`I'll send report ${i + 1} today`, { ts: String(NOW / 1000 - 600 + i) }));
  const found = await trackCommitments({ model: reader, messages: many, me: "UME", matters: memory.matters, now: NOW, timeZone: TZ });
  assert.equal(calls, 3);
  assert.equal(found.added.length, 12);
  assert.equal(memory.matters.get(found.added[11]).what, "Send report 12");

  // Nothing worth reading: no call.
  prompt = null;
  await trackCommitments({ model, messages: [message("ok")], me: "UME", matters: memory.matters, now: NOW, timeZone: TZ });
  assert.equal(prompt, null);
});

// --- Learning from the past -------------------------------------------------------

const DAY = 24 * H;
const past = (daysAgo, minutes = 0) => ((NOW - daysAgo * DAY + minutes * 60_000) / 1000).toFixed(6);
const said = (from, ts, text, extra = {}) => ({ channelId: `D${from}`, channelName: "DM", isDm: true, isGroupDm: false, participants: [], fromId: `U${from}`, fromName: from, isBot: false, ts, threadTs: null, permalink: null, replyCount: 0, text, ...extra });

test("a find belongs to the message it quotes, not to the number a model gives it", () => {
  const batch = ["kal subah tak contract bhej dungi", "I'll book the hospital appointment for ammi tonight", "are you in office today?", "I'll send it tonight", "ok, I'll send it tonight"].map((text) => ({ text }));
  assert.equal(quoted("I’ll book the hospital appointment", batch), batch[1]);
  assert.equal(quoted("Kal subah tak contract bhej dungi.", batch), batch[0]);
  assert.equal(quoted("book hospital appointment for ammi", batch), batch[1], "most of the words will do");
  assert.equal(quoted("I'll send it tonight", batch), batch[4], "said twice: the latest");
  assert.equal(quoted("pay 5 lakh to Neha today", batch), null, "words nobody wrote");
  assert.equal(quoted("today", batch), batch[2]);
  assert.equal(quoted("", batch), null);
});

test("the past: answered means a reply in the same chat within a day; a burst is one ask, and chatter none", () => {
  const me = (channel, ts, extra = {}) => said("ME", ts, "sure", { channelId: channel, fromId: "UME", ...extra });
  const received = [
    said("ASHA", past(10), "can you look at the deck?"),
    said("ASHA", past(10, 5), "slide 4 mostly, the numbers"),
    said("ASHA", past(9), "ok thanks"),
    said("ASHA", past(8), "which numbers do we use for the launch?"),
    said("VIK", past(7), "can you fill this survey for me?"),
    said("VIK", past(6), "please fill it when you can"),
    said("BOT", past(6), "your report is ready to view", { isBot: true }),
    said("DEV", past(5), "<@UME> can we ship the retry change?", { channelId: "CKYC", channelName: "#kyc", isDm: false }),
    said("DEV", past(4), "group chatter that names nobody at all", { channelId: "GX", isGroupDm: true }),
    said("LATE", past(0.5), "sent just now, too soon to judge"),
  ];
  const sent = [me("DASHA", past(10, 60)), me("DASHA", past(8, 90)), me("DVIK", past(4)), me("CKYC", past(4), { isDm: false, threadTs: past(5) })];
  const counts = countAnswers({ received, sent, me: "UME", until: NOW - 2 * DAY });
  const of = (id) => counts.filter((c) => c.id === id).map(({ asked, answered }) => [asked, answered])[0];
  assert.deepEqual(of("UASHA"), [2, 2]);
  assert.deepEqual(of("UVIK"), [2, 0], "two days later isn't an answer");
  assert.deepEqual(of("UDEV"), [1, 1]);
  assert.deepEqual(of("CKYC"), [1, 1]);
  assert.equal(of("UBOT"), undefined);
  assert.equal(of("ULATE"), undefined);
});

test("the past: pages are followed with pauses, a refusal is retried once, and only counts are kept", async () => {
  const { importance, db } = setup();
  const block = (from, id, ts, text) => `Channel: DM (ID: D${id})\nFrom: ${from} <x@y.z> (ID: U${id}) \nMessage_ts: ${ts}\nPermalink: [link](https://x.slack.com/archives/D${id}/p1)\nText: \n> ${text}`;
  const page = (blocks, cursor) => JSON.stringify({ results: blocks.map((b, i) => `### Result ${i + 1} of ${blocks.length}\n${b}\n\n---\n\n`).join(""), pagination_info: cursor ? `For the next page of results use cursor \`${cursor}\`\n` : "" });
  const calls = [];
  const pauses = [];
  let refused = false;
  const search = async (args) => {
    calls.push(args);
    if (args.channel_types) {
      if (!args.cursor) return { ok: true, text: page([block("Asha", "ASHA", past(9), "can you check the private launch numbers?")], "p2") };
      if (!refused) {
        refused = true;
        return { ok: true, isError: true, text: "ratelimited" };
      }
      return { ok: true, text: page([block("Vik", "VIK", past(8), "please fill the survey for me")]) };
    }
    if (args.keywords) return { ok: true, text: page([]) };
    return { ok: true, text: page([block("Me", "ASHA", past(9, 30), "done").replace("(ID: UASHA)", "(ID: UME)")]) };
  };
  const result = await learnFromHistory({ search, me: "UME", store: importance.store, now: () => NOW, pause: async (ms) => void pauses.push(ms) });
  assert.deepEqual({ ok: result.ok, people: result.people, pages: result.pages }, { ok: true, people: 2, pages: 4 });
  assert.equal(calls.length, 5);
  assert.deepEqual(pauses, [3_000, 30_000]);
  assert.ok(importance.store.rate("person", "UASHA") > importance.store.rate("person", "UVIK"));
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM habits").all()), /launch|survey/);
  // Nothing readable: an error to try again later, not a wrong lesson.
  const failed = await learnFromHistory({ search: async () => ({ ok: false, error: "signed out" }), me: "UME", store: importance.store, now: () => NOW, pause: async () => {} });
  assert.deepEqual(failed, { ok: false, messages: 0, people: 0, pages: 0, error: "signed out" });
});
