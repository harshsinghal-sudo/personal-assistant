const test = require("node:test");
const assert = require("node:assert/strict");
const { MockLanguageModelV3, simulateReadableStream } = require("ai/test");
const { Brain } = require("../src/main/brain/brain");
const { CardBroker } = require("../src/main/brain/cards");
const { ChatStore } = require("../src/main/store");

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

function textStep(text) {
  return [
    { type: "text-start", id: "t" },
    ...text.split(/(?<= )/).map((delta) => ({ type: "text-delta", id: "t", delta })),
    { type: "text-end", id: "t" },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
  ];
}

function toolStep(toolName, input, id = "call-1") {
  return [
    { type: "tool-call", toolCallId: id, toolName, input: JSON.stringify(input) },
    { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
  ];
}

/** A model that plays one scripted stream per step and records what it was sent. */
function scriptedModel(steps) {
  const prompts = [];
  let index = 0;
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      prompts.push(options.prompt);
      const chunks = steps[Math.min(index++, steps.length - 1)];
      return { stream: simulateReadableStream({ chunks, chunkDelayInMs: 1 }) };
    },
  });
  return { model, prompts };
}

function fakeManager() {
  const calls = [];
  return {
    calls,
    async listTools() {
      return {
        tools: [
          {
            name: "demo__send_message",
            server: "demo",
            tool: "send_message",
            description: "Sends a message",
            inputSchema: { type: "object", properties: { to: { type: "string" } }, required: ["to"] },
            readOnly: false,
          },
          {
            name: "demo__search",
            server: "demo",
            tool: "search",
            description: "Searches",
            inputSchema: { type: "object", properties: { q: { type: "string" } } },
            readOnly: true,
          },
        ],
      };
    },
    async callTool(request) {
      calls.push(request);
      return { ok: true, text: `ran ${request.name}`, isError: false, truncated: false };
    },
    cancel() {},
  };
}

function setup({ steps, manager = null, decide = () => ({ decision: "approve" }), getModel }) {
  const store = new ChatStore(":memory:");
  const events = [];
  const { model, prompts } = scriptedModel(steps ?? [textStep("Hi there.")]);
  let brain;
  const cards = new CardBroker({
    onChange: (card) => {
      brain.onCardChange(card);
      if (card.state === "pending") {
        const response = decide(card);
        if (response) setImmediate(() => cards.answer(card.id, response));
      }
    },
  });
  brain = new Brain({
    store,
    cards,
    getModel: getModel ?? (() => model),
    getToolManager: () => manager,
    broadcast: (channel, payload) => events.push({ channel, payload }),
    timeZone: "UTC",
  });
  const ended = (turnId) =>
    new Promise((resolve) => {
      const check = () => {
        const done = events.find(
          (e) => e.channel === "turn:update" && e.payload.id === turnId && e.payload.status !== "running"
        );
        if (done) resolve(done.payload);
        else setTimeout(check, 2);
      };
      check();
    });
  return { brain, store, cards, events, prompts, ended };
}

test("a plain answer streams, ends done and is saved with its question", async () => {
  const { brain, store, events, ended } = setup({ steps: [textStep("Hello, how can I help?")] });
  const started = brain.send({ text: "  hi  " });
  assert.equal(started.ok, true);
  const turn = await ended(started.turnId);
  assert.equal(turn.status, "done");
  assert.equal(turn.parts[0].text, "Hello, how can I help?");
  const chat = store.getChat(started.chatId);
  assert.deepEqual(
    chat.messages.map((m) => [m.role, m.text]),
    [
      ["user", "hi"],
      ["assistant", "Hello, how can I help?"],
    ]
  );
  assert.ok(events.some((e) => e.channel === "chats:changed"));
});

test("a tool that changes something runs only after the user approves its card", async () => {
  const manager = fakeManager();
  const { brain, ended } = setup({
    manager,
    steps: [toolStep("demo__send_message", { to: "Priya" }), textStep("Sent it.")],
  });
  const { turnId } = brain.send({ text: "message Priya" });
  const turn = await ended(turnId);
  assert.equal(turn.status, "done");
  const card = turn.parts.find((p) => p.type === "card").card;
  assert.equal(card.kind, "approval");
  assert.equal(card.state, "approved");
  assert.deepEqual(card.args, { to: "Priya" });
  assert.equal(manager.calls.length, 1);
  assert.equal(turn.parts.find((p) => p.type === "tool").state, "done");
  // The step that asked comes before its card.
  assert.deepEqual(turn.parts.slice(0, 2).map((p) => p.type), ["tool", "card"]);
  assert.equal(card.callId, "call-1");
});

test("a denied card never runs the tool, and the model hears it was declined", async () => {
  const manager = fakeManager();
  const { brain, prompts, ended } = setup({
    manager,
    decide: () => ({ decision: "deny" }),
    steps: [toolStep("demo__send_message", { to: "Priya" }), textStep("Okay, I won't.")],
  });
  const { turnId } = brain.send({ text: "message Priya" });
  const turn = await ended(turnId);
  assert.equal(manager.calls.length, 0);
  assert.equal(turn.parts.find((p) => p.type === "tool").state, "declined");
  const toolMessage = prompts[1].find((m) => m.role === "tool");
  assert.match(JSON.stringify(toolMessage), /declined/);
});

test("read-only tools run without a card, and their results are marked untrusted", async () => {
  const manager = fakeManager();
  const { brain, prompts, ended } = setup({
    manager,
    decide: () => assert.fail("no card expected"),
    steps: [toolStep("demo__search", { q: "contract" }), textStep("Found it.")],
  });
  const { turnId } = brain.send({ text: "find the contract" });
  const turn = await ended(turnId);
  assert.equal(turn.status, "done");
  assert.equal(turn.parts.some((p) => p.type === "card"), false);
  assert.match(JSON.stringify(prompts[1]), /untrusted/);
});

test("ask_user waits for the user's answer and passes it back", async () => {
  const { brain, prompts, ended } = setup({
    decide: (card) => (card.kind === "question" ? { answer: "Sam Lee" } : null),
    steps: [toolStep("ask_user", { question: "Which Sam?", options: ["Sam Lee", "Sam Ray"] }), textStep("Thanks.")],
  });
  const { turnId } = brain.send({ text: "email Sam" });
  const turn = await ended(turnId);
  const card = turn.parts.find((p) => p.type === "card").card;
  assert.equal(card.state, "answered");
  assert.equal(card.answer, "Sam Lee");
  assert.match(JSON.stringify(prompts[1]), /Sam Lee/);
});

test("Stop ends the turn as stopped and cancels a waiting card", async () => {
  const { brain, events, ended } = setup({
    decide: () => null,
    steps: [toolStep("ask_user", { question: "Which one?" }), textStep("never")],
  });
  const { turnId } = brain.send({ text: "do the thing" });
  // Once the card is up, however long a busy machine takes.
  while (!events.some((e) => e.channel === "turn:update" && e.payload.parts.some((p) => p.type === "card"))) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(brain.stop(turnId), true);
  const turn = await ended(turnId);
  assert.equal(turn.status, "stopped");
  assert.equal(turn.parts.find((p) => p.type === "card").card.state, "cancelled");
});

test("a follow-up in the same chat sends the earlier turn, and a busy chat refuses a second turn", async () => {
  const { brain, prompts, ended } = setup({ steps: [textStep("First answer.")] });
  const first = brain.send({ text: "first question" });
  assert.equal(brain.send({ chatId: first.chatId, text: "too soon" }).code, "BUSY");
  await ended(first.turnId);
  const second = brain.send({ chatId: first.chatId, text: "second question" });
  await ended(second.turnId);
  const sent = JSON.stringify(prompts.at(-1));
  assert.match(sent, /first question/);
  assert.match(sent, /First answer/);
  assert.match(sent, /second question/);
});

test("a model that can't start explains why, and the turn is saved as an error", async () => {
  const { brain, store, ended } = setup({
    getModel: () => {
      throw Object.assign(new Error("Add your OpenRouter API key in Settings to get answers."), { code: "NO_KEY" });
    },
  });
  const { turnId, chatId } = brain.send({ text: "hello" });
  const turn = await ended(turnId);
  assert.equal(turn.status, "error");
  assert.match(turn.error, /OpenRouter API key/);
  assert.equal(store.getChat(chatId).messages[1].status, "error");
});

/** A model whose whole answer went on thinking. */
const NOTHING = [{ type: "finish", finishReason: { unified: "length", raw: "length" }, usage }];

test("an answer that was all thinking is asked for once more, without thinking, and nothing is done twice", async () => {
  // Nothing at all the first time.
  const plain = setup({ steps: [NOTHING, textStep("On Monday, then.")] });
  const first = plain.brain.send({ text: "I'll send it on Monday instead" });
  const turn = await plain.ended(first.turnId);
  assert.equal(turn.status, "done");
  assert.equal(plain.store.getChat(first.chatId).messages.at(-1).text, "On Monday, then.");
  assert.equal(plain.prompts.length, 2);
  assert.deepEqual(plain.prompts[1].filter((m) => m.role !== "system").map((m) => m.role), ["user"], "the empty answer isn't sent back");
  // A tool ran, then nothing: the second try sees its result instead of running it again.
  const manager = fakeManager();
  const after = setup({ steps: [toolStep("demo__search", { q: "refunds" }), NOTHING, textStep("Found one.")], manager });
  const second = after.brain.send({ text: "look for refunds" });
  await after.ended(second.turnId);
  assert.equal(after.store.getChat(second.chatId).messages.at(-1).text, "Found one.");
  assert.equal(manager.calls.length, 1);
  assert.deepEqual(after.prompts[2].filter((m) => m.role !== "system").map((m) => m.role), ["user", "assistant", "tool"]);
});

test("a model that never answers says so, instead of leaving an empty reply", async () => {
  const { brain, store, prompts, ended } = setup({ steps: [NOTHING] });
  const { chatId, turnId } = brain.send({ text: "hello" });
  assert.equal((await ended(turnId)).status, "error");
  assert.equal(store.getChat(chatId).messages.at(-1).text, "The model gave no answer. Try again.");
  assert.equal(prompts.length, 2);
});
