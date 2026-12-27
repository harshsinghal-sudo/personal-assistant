// Which text some quoted words are from (PRD Phase 3 → Importance, D27). A small model
// going through several messages sometimes skips one, and every number after it is off by
// one: an urgent message then gets the reading of a thank-you. So each thing it says about
// a message has to quote that message, and code looks the quote up.

const wordsOf = (text) => String(text ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
/** This share of the quoted words is enough when they aren't there in a row. */
const MOST = 0.7;

/**
 * @param {string} said words copied from one of the texts
 * @param {string[]} texts
 * @returns {number[]} the texts that have them in a row, else the one with most of them
 */
function quotedIn(said, texts) {
  const words = wordsOf(said);
  if (!words.length) return [];
  const row = ` ${words.join(" ")} `;
  const theirs = texts.map(wordsOf);
  const whole = texts.map((_, index) => index).filter((index) => ` ${theirs[index].join(" ")} `.includes(row));
  if (whole.length || words.length < 3) return whole;
  const share = theirs.map((list) => {
    const has = new Set(list);
    return words.filter((word) => has.has(word)).length / words.length;
  });
  const best = share.indexOf(Math.max(...share));
  return share[best] >= MOST ? [best] : [];
}

module.exports = { quotedIn, wordsOf };
