// Cards the assistant puts in front of the user mid-turn (PRD P0-3, P0-5):
//   approval: a tool that would change something outside the app. It runs only
//             after Approve; Deny, Stop or the turn ending means it never runs.
//   question: the assistant's ask_user tool, answered by typing or a click.
// Only the user's answer, through the window, settles a card: the model can't.

const crypto = require("node:crypto");

const MAX_ANSWER_CHARS = 2_000;

class CardBroker {
  /** @param {{ onChange?: (card: object) => void }} options */
  constructor({ onChange = () => {} } = {}) {
    this.onChange = onChange;
    /** @type {Map<string, { card: object, resolve: (value: object) => void }>} */
    this.open = new Map();
  }

  /**
   * Shows a card and waits for the user.
   * @param {string} turnId
   * @param {{ kind: "approval", server: string, tool: string, args: object } |
   *         { kind: "question", question: string, options?: string[] }} spec
   * @param {AbortSignal} [signal] the turn's: aborting settles the card as cancelled
   * @returns {Promise<{ state: "approved" | "denied" | "answered" | "cancelled", answer?: string }>}
   */
  ask(turnId, spec, signal) {
    const card = { id: crypto.randomUUID(), turnId, ...spec, state: "pending" };
    if (signal?.aborted) return Promise.resolve({ state: "cancelled" });
    return new Promise((resolve) => {
      const onAbort = () => this._settle(card.id, { state: "cancelled" });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.open.set(card.id, {
        card,
        resolve: (result) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(result);
        },
      });
      this.onChange({ ...card });
    });
  }

  _settle(id, result) {
    const entry = this.open.get(id);
    if (!entry) return false;
    this.open.delete(id);
    const card = { ...entry.card, state: result.state, ...(result.answer ? { answer: result.answer } : {}) };
    this.onChange(card);
    entry.resolve(result);
    return true;
  }

  /**
   * The user's answer from a window. Returns false when the card is gone or the
   * answer doesn't fit the card.
   */
  answer(id, response) {
    const entry = this.open.get(id);
    if (!entry || !response || typeof response !== "object") return false;
    if (entry.card.kind === "approval") {
      if (response.decision === "approve") return this._settle(id, { state: "approved" });
      if (response.decision === "deny") return this._settle(id, { state: "denied" });
      return false;
    }
    if (entry.card.kind === "question") {
      if (response.decision === "dismiss") return this._settle(id, { state: "cancelled" });
      const answer = typeof response.answer === "string" ? response.answer.trim() : "";
      if (!answer || answer.length > MAX_ANSWER_CHARS) return false;
      return this._settle(id, { state: "answered", answer });
    }
    return false;
  }

  /** The pending question for a turn, if any: a typed reply answers it. */
  pendingQuestion(turnId) {
    for (const { card } of this.open.values()) {
      if (card.turnId === turnId && card.kind === "question") return { ...card };
    }
    return null;
  }

  cancelTurn(turnId) {
    for (const [id, { card }] of [...this.open]) {
      if (card.turnId === turnId) this._settle(id, { state: "cancelled" });
    }
  }
}

module.exports = { CardBroker };
