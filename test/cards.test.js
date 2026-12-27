const test = require("node:test");
const assert = require("node:assert/strict");
const { CardBroker } = require("../src/main/brain/cards");

function broker() {
  const changes = [];
  const cards = new CardBroker({ onChange: (card) => changes.push(card) });
  return { cards, changes };
}

test("an approval card waits for a decision and reports it", async () => {
  const { cards, changes } = broker();
  const answer = cards.ask("turn-1", { kind: "approval", server: "demo", tool: "send", args: { to: "a" } });
  const card = changes[0];
  assert.equal(card.state, "pending");
  assert.equal(cards.answer(card.id, { decision: "approve" }), true);
  assert.deepEqual(await answer, { state: "approved" });
  assert.equal(changes.at(-1).state, "approved");
  // A card is answered once.
  assert.equal(cards.answer(card.id, { decision: "deny" }), false);
});

test("a question card takes a short answer or a dismissal", async () => {
  const { cards, changes } = broker();
  const first = cards.ask("turn-1", { kind: "question", question: "Which Sam?", options: ["Sam Lee"] });
  assert.equal(cards.pendingQuestion("turn-1").id, changes[0].id);
  assert.equal(cards.answer(changes[0].id, { answer: "x".repeat(2001) }), false);
  cards.answer(changes[0].id, { answer: " Sam Lee " });
  assert.deepEqual(await first, { state: "answered", answer: "Sam Lee" });

  const second = cards.ask("turn-1", { kind: "question", question: "Which day?" });
  cards.answer(changes.at(-1).id, { decision: "dismiss" });
  assert.equal((await second).state, "cancelled");
});

test("wrong answers for a card's kind are refused", () => {
  const { cards, changes } = broker();
  void cards.ask("turn-1", { kind: "approval", server: "demo", tool: "send", args: {} });
  assert.equal(cards.answer(changes[0].id, { answer: "yes" }), false);
  assert.equal(cards.answer("no-such-card", { decision: "approve" }), false);
});

test("stopping a turn cancels its cards, and an aborted signal never shows one", async () => {
  const { cards, changes } = broker();
  const pending = cards.ask("turn-1", { kind: "approval", server: "demo", tool: "send", args: {} });
  void cards.ask("turn-2", { kind: "approval", server: "demo", tool: "send", args: {} });
  cards.cancelTurn("turn-1");
  assert.equal((await pending).state, "cancelled");
  assert.equal(changes.filter((c) => c.state === "pending").length, 2);
  assert.equal(changes.filter((c) => c.state === "cancelled").length, 1);

  const controller = new AbortController();
  controller.abort();
  assert.equal((await cards.ask("turn-3", { kind: "question", question: "?" }, controller.signal)).state, "cancelled");
});
