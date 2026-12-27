const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { MockLanguageModelV3, simulateReadableStream } = require("ai/test");
const { Brain } = require("../src/main/brain/brain");
const { CardBroker } = require("../src/main/brain/cards");
const { ChatStore } = require("../src/main/store");
const { SkillStore, parseSkill } = require("../src/main/skills/skillStore");
const { Notebook } = require("../src/main/skills/notebook");
const { Skills } = require("../src/main/skills/skills");
const { splitInput } = require("../src/main/skills/planner");

const NOW = Date.UTC(2026, 11, 27, 11, 0);
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const TRANSCRIPT = `Asha: refunds fail 3.2 percent of the time.\nMeera: raise the timeout to 30 seconds.\n${"Asha: more talk about refunds.\n".repeat(50)}`;
const plan = (fields) => JSON.stringify({ status: "ready", instruction: "", request: "", actions: [], question: null, unsupported: [], suggestions: [], ...fields });
const summarizeThenNote = (instruction) =>
  plan({
    instruction,
    actions: [
      { id: "a1", skill: "summarize", input: { material: "$material", kind: "meeting" } },
      { id: "a2", skill: "make-note", input: { content: "$a1", title: "Refunds" } },
    ],
  });
const NOTE = '---\ntitle: "Payments: refunds"\ncreated: 2020-01-01\ntags: [payments, refunds]\n---\n\nThe timeout goes up to 30 seconds.';
const SKILL = "---\nname: draft-reply\ndescription: Draft a reply. Use when asked for one.\ninputs:\n  material: The message.\nreturns: The reply.\neffect: none\n---\n\nWrite a short reply.";

/** A model that gives these answers in turn, and records what it was asked. */
function answers(...texts) {
  const asked = [];
  let index = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      asked.push({ system: prompt[0].content, user: prompt.at(-1).content.map((part) => part.text).join("") });
      const answer = texts[index++];
      if (answer === undefined) throw new Error("Asked more often than expected");
      const { text, finish = "stop" } = typeof answer === "string" ? { text: answer } : answer;
      return { content: [{ type: "text", text }], finishReason: { unified: finish, raw: finish }, usage, warnings: [] };
    },
  });
  return { model, asked };
}

function setup(t, ...texts) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "assistant-skills-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const { model, asked } = answers(...texts);
  const store = new SkillStore({ dataDir });
  const notebook = new Notebook({ dir: path.join(dataDir, "notes"), now: () => NOW, timeZone: () => "UTC" });
  const skills = new Skills({ store, notebook, getModel: () => model, now: () => NOW, timeZone: () => "UTC" });
  return { dataDir, asked, store, notebook, skills, model };
}
const never = async () => assert.fail("nothing should be asked");

test("the skills and the prompt that ship with the app can be used", (t) => {
  const { store } = setup(t);
  assert.deepEqual(store.list().map((s) => [s.name, s.effect, s.origin]), [
    ["make-note", "note", "built-in"],
    ["save-skill", "skill", "built-in"],
    ["summarize", "none", "built-in"],
  ]);
  assert.ok(store.list().every((s) => Object.keys(s.inputs).length));
  const { text } = store.planner();
  for (const slot of ["SKILLS", "NOW", "ABOUT_USER", "MEMORY", "RECENT"]) assert.ok(text.includes(`{{${slot}}}`), slot);
  const files = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).build.files;
  assert.ok(files.includes("skills/**/*") && files.includes("prompts/**/*"), "both folders are in the packaged app");
});

test("what was pasted is told apart from what was asked, at either end", () => {
  assert.deepEqual(splitInput("Long talk.\n\nMake a note  of this!", "make a note of this".replace("make", "Make")), { instruction: "Make a note of this", material: "Long talk." });
  assert.deepEqual(splitInput("summarise this:\nLong talk.", "summarise this"), { instruction: "summarise this", material: ":\nLong talk.".trim() });
  assert.deepEqual(splitInput("note the call is at 10", "note the call is at 10"), { instruction: "note the call is at 10", material: "" });
  // A quote that isn't there: the whole message is the material, so nothing is lost.
  assert.deepEqual(splitInput("abc\n\ndef", "something else"), { instruction: "something else", material: "abc\n\ndef" });
  // Hindi letters are letters, not punctuation after the request.
  const hindi = "आशा: टाइमआउट बढ़ा देते हैं।\nमीरा: ठीक है।";
  assert.equal(splitInput(`Make a note of this:\n${hindi}`, "Make a note of this").material, `:\n${hindi}`);
  assert.ok(splitInput(`Hi. Make a note of this:\n${hindi}`, "Make a note of this").material.includes(hindi));
});

test("a pasted meeting is summarized, and the summary saved as a note file", async (t) => {
  const { skills, asked, notebook, dataDir } = setup(t, summarizeThenNote("Make a note of this meeting"), "The timeout goes up to 30 seconds.", NOTE);
  const steps = [];
  const result = await skills.run({ text: `${TRANSCRIPT}\n\nMake a note of this meeting`, ask: never, onStep: (step) => steps.push(step) });
  assert.equal(result.status, "done");
  assert.equal(result.instruction, "Make a note of this meeting");
  assert.equal(result.show, "The timeout goes up to 30 seconds.");
  assert.match(asked[0].system, /## summarize\nTurn long or messy text/);
  assert.match(asked[0].system, /today Sun 2026-12-27/);
  assert.doesNotMatch(asked[0].system, /\{\{/);
  assert.match(asked[1].user, /refunds fail 3\.2 percent/);
  assert.doesNotMatch(asked[1].user, /Make a note of this meeting/, "the request isn't summarized with the meeting");
  assert.match(asked[2].user, /<input name="content">\nThe timeout goes up/);
  const [note] = notebook.list();
  assert.equal(note.title, "Payments: refunds");
  assert.equal(note.created, "2026-12-27", "today, whatever the model wrote");
  assert.deepEqual(note.tags, ["payments", "refunds"]);
  assert.equal(fs.readFileSync(path.join(dataDir, "notes", note.id), "utf8"), '---\ntitle: "Payments: refunds"\ncreated: 2026-12-27\ntags: [payments, refunds]\n---\n\nThe timeout goes up to 30 seconds.\n');
  assert.deepEqual(steps.at(-1), { id: "a2", label: "Note saved: Payments: refunds", state: "done", note: { action: "saved-note", file: note.id, text: "Payments: refunds" } });
});

test("saving something word for word doesn't go through a model", async (t) => {
  const { skills, asked, notebook } = setup(t, plan({ instruction: "save this word for word", actions: [{ id: "a1", skill: "make-note", input: { content: "$material", title: "Refund call" } }] }));
  await skills.run({ text: `${TRANSCRIPT}\n\nsave this word for word`, ask: never });
  assert.equal(asked.length, 1);
  assert.equal(notebook.list()[0].body, TRANSCRIPT.trim());
});

test("a plan that names something that doesn't exist is corrected, or nothing runs", async (t) => {
  const bad = plan({ actions: [{ id: "a1", skill: "send-email", input: {} }] });
  const good = plan({ actions: [{ id: "a1", skill: "make-note", input: { content: "The call is at 10.", secretly: "x" } }] });
  const first = setup(t, bad, good, "The call is at 10.");
  assert.equal((await first.skills.run({ text: "note the call is at 10", ask: never })).status, "done");
  assert.match(first.asked[1].user, /there is no skill called send-email/);
  assert.doesNotMatch(first.asked[2].user, /secretly/);

  for (const answer of [bad, "I can't do that.", plan({ actions: [{ id: "a1", skill: "make-note", input: { content: "$a2" } }] }), plan({ actions: [{ id: "a1", skill: "summarize", input: { material: "$material" } }] })]) {
    const { skills, notebook } = setup(t, answer, answer);
    await assert.rejects(skills.run({ text: "note this", ask: never }), /No usable plan/);
    assert.equal(notebook.list().length, 0);
  }
});

test("an unclear request is asked about once, then done with the answer", async (t) => {
  const question = plan({ status: "ask", question: { text: "Which meeting?", options: ["Design", "Payments"] }, actions: [{ id: "a1", skill: "make-note", input: { content: "x" } }] });
  const { skills, asked, notebook } = setup(t, question, plan({ actions: [{ id: "a1", skill: "make-note", input: { content: "Design is at 9." } }] }), "Design is at 9.");
  const cards = [];
  const result = await skills.run({ text: "note my meeting moved to 9", ask: async (spec) => (cards.push(spec), { state: "answered", answer: "Design" }) });
  assert.deepEqual(cards, [{ kind: "question", question: "Which meeting?", options: ["Design", "Payments"] }]);
  assert.match(asked[1].system, /The user answered: Design/);
  assert.equal(result.status, "done");
  assert.equal(notebook.list().length, 1, "nothing ran before the answer");

  const skipped = setup(t, question);
  assert.equal((await skipped.skills.run({ text: "note it", ask: async () => ({ state: "cancelled" }) })).status, "no_answer");
  assert.equal(skipped.notebook.list().length, 0);
});

test("when a step fails, what depends on it doesn't run", async (t) => {
  const { skills, notebook } = setup(t, summarizeThenNote("note this"), { text: "Half a summ", finish: "length" });
  const steps = [];
  const result = await skills.run({ text: `${TRANSCRIPT}\n\nnote this`, ask: never, onStep: (step) => steps.push([step.id, step.state]) });
  assert.equal(result.status, "failed");
  assert.deepEqual(result.failed.map((f) => f.skill), ["summarize", "make-note"]);
  assert.deepEqual(steps, [["a1", "running"], ["a1", "failed"], ["a2", "failed"]]);
  assert.equal(notebook.list().length, 0);
});

test("a skill is saved only after the user approves the text", async (t) => {
  const make = plan({ actions: [{ id: "a1", skill: "save-skill", input: { description: "short replies" } }] });
  const no = setup(t, make, SKILL);
  const refused = await no.skills.run({ text: "make a skill", ask: async () => ({ state: "denied" }) });
  assert.match(refused.failed[0].reason, /declined/);
  assert.equal(no.store.get("draft-reply"), null);

  const yes = setup(t, make, `\`\`\`markdown\n${SKILL}\n\`\`\``);
  const cards = [];
  await yes.skills.run({ text: "make a skill", ask: async (spec) => (cards.push(spec), { state: "approved" }) });
  assert.equal(cards[0].kind, "approval");
  assert.equal(cards[0].preview, SKILL);
  assert.equal(yes.store.get("draft-reply").origin, "own");
});

test("a skill file is found among a model's own words, and corrected once when it can't be used", async (t) => {
  const make = plan({ actions: [{ id: "a1", skill: "save-skill", input: { description: "short replies" } }] });
  const approve = async () => ({ state: "approved" });
  for (const wrapped of [`Here it is:\n\n${SKILL}`, `Here it is:\n\`\`\`markdown\n${SKILL}\n\`\`\`\nTell me if you want changes.`]) {
    const { skills, store } = setup(t, make, wrapped);
    await skills.run({ text: "make a skill", ask: approve });
    assert.equal(store.get("draft-reply").text, SKILL);
  }
  // The line that ends the header is the one models forget.
  const open = setup(t, make, SKILL.replace("effect: none\n---", "effect: none"));
  await open.skills.run({ text: "make a skill", ask: approve });
  assert.equal(open.store.get("draft-reply").body, "Write a short reply.");
  const note = open.notebook.add({ text: NOTE.replace("refunds]\n---", "refunds]") });
  assert.deepEqual([note.title, note.body], ["Payments: refunds", "The timeout goes up to 30 seconds."]);
  const fixed = setup(t, make, "Sure, I'll write that.", SKILL);
  assert.equal((await fixed.skills.run({ text: "make a skill", ask: approve })).status, "done");
  assert.match(fixed.asked[2].user, /couldn't be used/);
  const hopeless = setup(t, make, "No.", "Still no.");
  assert.equal((await hopeless.skills.run({ text: "make a skill", ask: approve })).status, "failed");
  assert.equal(hopeless.store.list().length, 3);
});

test("changing a built-in skill gives it that skill's text, keeps our copy, and can be put back", async (t) => {
  const { skills, store, asked } = setup(t, plan({ actions: [{ id: "a1", skill: "save-skill", input: { description: "actions first", current: "summarize" } }] }), "", "");
  const original = store.get("summarize").text;
  asked.length = 0;
  await skills.run({ text: "put actions first", ask: never });
  assert.ok(asked[1].user.includes(original));
  store.save(original.replace("Summarise the material", "Put actions first. Summarise the material"), { expect: "summarize" });
  assert.equal(store.get("summarize").origin, "changed");
  fs.rmSync(store.ownFile("summarize"));
  assert.equal(store.get("summarize").text, original);
  assert.equal(store.ownFile("summarize"), null);
});

test("no skill can give itself more than text or a note", (t) => {
  const { store } = setup(t);
  for (const [from, to] of [["effect: none", "effect: skill"], ["effect: none", "effect: send"], ["draft-reply", "../../evil"], ["draft-reply", "Draft Reply"], ["description: Draft a reply. Use when asked for one.\n", ""]]) {
    assert.throws(() => store.save(SKILL.replace(from, to)), undefined, to);
  }
  assert.throws(() => parseSkill("just text"), /header/);
  assert.throws(() => store.save(SKILL, { expect: "summarize" }), /Keep the name/);
  assert.throws(() => store.savePlanner("no slots"), /SKILLS/);
  assert.equal(store.list().length, 3);
  assert.equal(store.ownFile("../assistant"), null);
});

test("notes keep apart, keep links, leave out passwords, and stay in their folder", (t) => {
  const { notebook } = setup(t);
  const link = "https://docs.example.com/d/1a2B3c4D5e6F7g8H9i0J1k2L3m4N5o6P7q8R";
  const first = notebook.add({ text: `The wifi password is Blue99!. See ${link}`, title: "Office" });
  assert.equal(first.hidden, true);
  assert.doesNotMatch(notebook.get(first.id).body, /Blue99/);
  assert.ok(notebook.get(first.id).body.includes(link));
  assert.equal(notebook.add({ text: "Password: [left out: password]" }).body, "Password: [left out: password]");
  const second = notebook.add({ text: "Another", title: "Office" });
  assert.notEqual(first.id, second.id);
  assert.equal(notebook.add({ text: "कल की मीटिंग 11 बजे है" }).title, "कल की मीटिंग 11 बजे है");
  // A pasted file with a header of its own is kept whole.
  assert.match(notebook.add({ text: "---\nlayout: post\n---\nHello" }).body, /layout: post/);
  assert.throws(() => notebook.add({ text: "  " }), /nothing to save/);
  for (const id of ["../assistant.db", "/etc/hosts", "..", ".hidden.md", null]) assert.equal(notebook.file(id), null);
});

test("notes are found by their words, titles first", (t) => {
  const { notebook } = setup(t);
  notebook.add({ text: "Lunch options near the office, and pricing.", title: "Lunch" });
  notebook.add({ text: "They want 52,000 a month.", title: "Vendor pricing call" });
  assert.equal(notebook.search("what did the vendor say about pricing?")[0].title, "Vendor pricing call");
  assert.deepEqual(notebook.search("holiday"), []);
});

// In chat ------------------------------------------------------------------------

function chat(t, streams, ...texts) {
  const parts = setup(t, ...texts);
  const prompts = [];
  let index = 0;
  const chatModel = new MockLanguageModelV3({
    doStream: async (options) => {
      prompts.push(options);
      return { stream: simulateReadableStream({ chunks: streams[Math.min(index++, streams.length - 1)] }) };
    },
  });
  const store = new ChatStore(":memory:");
  const kept = [];
  const turns = [];
  const memory = { keep: async (turn) => (kept.push(turn), []), forRequest: async () => ({ facts: [], past: [], plate: [], plateLeft: 0 }) };
  const brain = new Brain({
    store,
    cards: new CardBroker(),
    getModel: () => chatModel,
    getToolManager: () => null,
    broadcast: (channel, payload) => channel === "turn:update" && payload.status !== "running" && turns.push(payload),
    memory,
    skills: parts.skills,
    now: () => NOW,
    timeZone: "UTC",
  });
  const say = async (text, chatId = null) => {
    const { turnId, ...started } = brain.send({ chatId, text });
    assert.equal(started.ok, true, started.message);
    while (!turns.some((turn) => turn.id === turnId)) await new Promise((resolve) => setTimeout(resolve, 2));
    return turns.find((turn) => turn.id === turnId);
  };
  return { ...parts, store, prompts, kept, say };
}
const says = (text) => [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: text }, { type: "text-end", id: "t" }, { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage }];
const uses = (toolName, input = {}) => [{ type: "tool-call", toolCallId: "c1", toolName, input: JSON.stringify(input) }, { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage }];

test("in chat: the steps, the summary and Undo are in the reply, and only the user's words reach memory", async (t) => {
  const { say, store, kept, notebook } = chat(t, [uses("use_skills"), says("I saved a note of it.")], summarizeThenNote("Make a note of this meeting"), "The timeout goes up.", NOTE);
  const long = `${TRANSCRIPT.repeat(20)}\n\nMake a note of this meeting`;
  assert.ok(long.length > 30_000);
  const turn = await say(long);
  assert.equal(turn.status, "done");
  const saved = store.getChat(turn.chatId).messages[1];
  assert.deepEqual(saved.steps.map((step) => step.label), ["Working out the steps", "Summarize", "Note saved: Payments: refunds"]);
  assert.equal(saved.steps[2].note.file, notebook.list()[0].id);
  assert.equal(saved.text, "The timeout goes up.\n\nI saved a note of it.");
  assert.equal(kept[0].said, "Make a note of this meeting");
  assert.deepEqual(kept[0].handled, [{ kind: "note", text: "Payments: refunds" }]);
});

test("in chat: a paste the model copies out itself still doesn't count as the user's words", async (t) => {
  const { say, kept, notebook } = chat(t, [uses("use_skills", { content: `Meeting transcript:\n\n${TRANSCRIPT.replace(/\n/g, " ")}` }), says("Saved.")], summarizeThenNote("make a note of this meeting"), "Summary.", NOTE);
  await say(`${TRANSCRIPT}\n\nmake a note of this meeting`);
  assert.equal(notebook.list().length, 1);
  assert.equal(kept[0].said, "make a note of this meeting");
});

test("in chat: text a tool returned is worked on as it is", async (t) => {
  const { say, asked, kept } = chat(t, [uses("use_skills", { content: "Asha: ship on Thursday." }), says("Done.")], plan({ instruction: "summarise the launch thread", actions: [{ id: "a1", skill: "summarize", input: { material: "$material" } }] }), "It ships on Thursday.");
  await say("summarise the launch thread");
  assert.match(asked[0].user, /^<material>\nAsha: ship on Thursday/);
  assert.equal(kept[0].said, "summarise the launch thread");
});

test("in chat: a later message can point to what was pasted before", async (t) => {
  const { say, asked, notebook } = chat(t, [says("What should I do with it?"), uses("use_skills"), says("Saved.")], summarizeThenNote("now make a note of it"), "Summary.", NOTE);
  const first = await say(TRANSCRIPT);
  await say("now make a note of it", first.chatId);
  assert.match(asked[0].user, /^<earlier_material>\nAsha: refunds/);
  assert.match(asked[1].user, /refunds fail 3\.2 percent/);
  assert.equal(notebook.list().length, 1);
});

test("in chat: skills are offered, notes can be searched, and an ordinary answer runs none", async (t) => {
  const { say, prompts, asked, notebook } = chat(t, [says("Paris."), uses("find_notes", { about: "vendor pricing" }), says("52,000.")]);
  notebook.add({ text: "They want 52,000 a month.", title: "Vendor pricing call" });
  await say("capital of France?");
  assert.equal(asked.length, 0);
  const names = prompts[0].tools.map((entry) => entry.name);
  assert.ok(names.includes("use_skills") && names.includes("find_notes"));
  assert.match(prompts[0].prompt[0].content, /call use_skills/);
  await say("what did the vendor want?");
  assert.match(JSON.stringify(prompts[2].prompt.at(-1)), /52,000 a month/);
});
