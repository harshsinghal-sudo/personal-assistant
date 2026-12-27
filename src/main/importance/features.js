// What makes something matter to the user, as numbers (PRD Phase 3 → Importance).
// Half come from code, which knows who wrote, where, and how the user has answered them
// before. Half come from the model, which read what the message asks (read.js). The score
// is a plain weighted sum turned into a chance from 0 to 1, so every ranking can be
// explained in words, and what the user does can move the weights (importance.js).

/** What each feature adds before the assistant has learned anything about this user. */
const WEIGHTS = Object.freeze({
  bias: -3.2,
  // Who it's from and where.
  dm: 0.6,
  named: 0.3,
  crowd: -1,
  bot: -1.6,
  keyPerson: 1,
  priorityPlace: 0.4,
  inThread: 0.4,
  person: 1.2,
  place: 0.6,
  chasing: 0.7,
  othersReplied: -0.4,
  markedImportant: 0.5,
  area: 0.3,
  // What it asks.
  decide: 1.4,
  do: 1.1,
  answer: 1,
  onYou: 1.6,
  ifIgnored: 1.6,
  soon: 0.9,
  plate: 0.9,
  harmless: -0.8,
});

/** Learning can soften these, never switch them off: they're what being important means. */
const STAKES = new Set(["decide", "do", "answer", "onYou", "ifIgnored", "soon", "plate"]);
const STAKES_FLOOR = 0.3;
/** The most learning can move any one weight. */
const MAX_SHIFT = 1.5;

const ASKS = new Set(["decide", "do", "answer"]);
const SOON = { now: 1, today: 0.6, week: 0.2, none: 0 };

const clip = (value, low, high) => Math.min(high, Math.max(low, value));
const sigmoid = (x) => 1 / (1 + Math.exp(-x));
const logit = (p) => Math.log(p / (1 - p));

/** How much more or less often than usual the user answers here: -1 to 1. */
function habitValue(rate, usual) {
  return clip((logit(clip(rate, 0.02, 0.98)) - logit(clip(usual, 0.1, 0.9))) / 2, -1, 1);
}

/** The share of what's asked of them that people answer in Slack, give or take. */
const TYPICAL_RATE = 0.4;
/** It takes about this many messages to know the user's own share. */
const RATE_EVIDENCE = 20;

/**
 * How strict to be with this user. Someone who answers one message in five wants a
 * shorter list than someone who answers every second one, so the whole scale moves.
 * @returns {number} added to the bias: below 0 is stricter
 */
function strictness(rate, asked) {
  return clip((logit(clip(rate, 0.02, 0.98)) - logit(TYPICAL_RATE)) / 2, -0.8, 0.3) * (asked / (asked + RATE_EVIDENCE));
}

/**
 * @param {object} item an item from awake/sources.js
 * @param {{ ask?: string, onYou?: number, ifIgnored?: number, by?: string, plate?: number | null } | null} reading
 *   what the model made of it, or null when it couldn't be asked
 * @param {{ keyPeople?: { name: string, slackId?: string }[], priorityChannels?: string[], areaTerms?: string[],
 *   inThread?: boolean, person?: number, place?: number, chasing?: boolean }} context
 * @returns {Record<string, number>} the features that aren't zero
 */
function featuresOf(item, reading, context = {}) {
  const about = item.about ?? {};
  const who = String(item.who ?? "").trim().toLowerCase();
  const keyPerson = (context.keyPeople ?? []).some(
    (person) => (person.slackId && person.slackId === item.whoId) || (who && person.name.trim().toLowerCase() === who)
  );
  const place = String(item.place ?? "").replace(/^#/, "").toLowerCase();
  const text = `${item.text ?? ""}\n${item.context ?? ""}`.toLowerCase();
  const values = {
    bias: 1,
    dm: item.kind === "dm" && !about.groupDm ? 1 : 0,
    named: about.named ? 1 : 0,
    crowd: clip((about.othersTagged ?? 0) / 3, 0, 1),
    bot: about.bot ? 1 : 0,
    keyPerson: keyPerson ? 1 : 0,
    priorityPlace: (context.priorityChannels ?? []).some((name) => name.replace(/^#/, "").toLowerCase() === place) ? 1 : 0,
    inThread: context.inThread ? 1 : 0,
    person: context.person ?? 0,
    place: context.place ?? 0,
    chasing: context.chasing ? 1 : 0,
    othersReplied: about.othersReplied ? 1 : 0,
    markedImportant: item.important ? 1 : 0,
    area: (context.areaTerms ?? []).some((term) => term.length >= 3 && text.includes(term.toLowerCase())) ? 1 : 0,
  };
  if (reading) {
    if (ASKS.has(reading.ask)) values[reading.ask] = 1;
    values.onYou = clip(Number(reading.onYou) || 0, 0, 3) / 3;
    values.ifIgnored = clip(Number(reading.ifIgnored) || 0, 0, 3) / 3;
    values.soon = SOON[reading.by] ?? 0;
    values.plate = reading.plate ? 1 : 0;
    // Someone asks, but nothing happens if it's never answered: lunch, a poll, a joke.
    values.harmless = ASKS.has(reading.ask) && !values.ifIgnored ? 1 : 0;
  }
  const out = {};
  for (const [name, value] of Object.entries(values)) if (value) out[name] = Math.round(value * 1000) / 1000;
  return out;
}

/** This user's weights: the defaults moved by what was learned, within limits. */
function weightsFor(shifts = {}) {
  const out = {};
  for (const [name, start] of Object.entries(WEIGHTS)) {
    let weight = start + clip(Number(shifts[name]) || 0, -MAX_SHIFT, MAX_SHIFT);
    if (STAKES.has(name)) weight = Math.max(weight, start * STAKES_FLOOR);
    out[name] = weight;
  }
  return out;
}

/** The chance the user would act on it, 0 to 1. */
function scoreOf(features, weights = WEIGHTS) {
  let sum = 0;
  for (const [name, value] of Object.entries(features)) sum += (weights[name] ?? 0) * value;
  return sigmoid(sum);
}

const firstName = (name) => String(name ?? "").trim().split(/\s+/)[0] || "them";

/**
 * Why it ranks where it does, in a few plain words each, strongest first.
 * @param {{ up?: boolean }} options up: reasons to show it; otherwise reasons it can wait
 */
function reasonsFor(features, weights, item, reading, { up = true, plate = null } = {}) {
  const who = firstName(item.who);
  const f = (name) => features[name] ?? 0;
  const said = [
    f("decide") && ["decide", "Asks you to decide"],
    f("do") && ["do", "Asks you to do something"],
    f("answer") && ["answer", "Asks you something"],
    f("ifIgnored") >= 0.9 && ["ifIgnored", "A lot rides on it"],
    f("ifIgnored") >= 0.6 && f("ifIgnored") < 0.9 && ["ifIgnored", "Someone is stuck without you"],
    f("soon") >= 1 && ["soon", "Can't wait"],
    f("soon") >= 0.6 && f("soon") < 1 && ["soon", "Wanted today"],
    f("plate") && ["plate", plate ? `Moves “${plate}”` : "Moves something on your plate"],
    f("chasing") && ["chasing", `${who} asked before`],
    f("keyPerson") && ["keyPerson", "One of your key people"],
    f("person") >= 0.35 && ["person", `You usually answer ${who}`],
    f("place") >= 0.35 && ["place", "You usually answer here"],
    f("inThread") && ["inThread", "You're in this thread"],
    f("markedImportant") && ["markedImportant", "Gmail marked it important"],
    f("bot") && ["bot", "Automatic message"],
    f("crowd") >= 0.6 && ["crowd", "Several people tagged"],
    f("othersReplied") && ["othersReplied", "Someone already replied"],
    f("harmless") && ["harmless", "Nothing depends on it"],
    f("person") <= -0.35 && ["person", `You rarely answer ${who}`],
    f("place") <= -0.35 && ["place", "You rarely answer here"],
  ]
    .filter(Boolean)
    .map(([name, words]) => ({ words, pull: (weights[name] ?? 0) * f(name) }));
  const picked = said
    .filter((reason) => (up ? reason.pull > 0 : reason.pull < 0))
    .sort((a, b) => Math.abs(b.pull) - Math.abs(a.pull))
    .slice(0, 3)
    .map((reason) => reason.words);
  if (!up && !picked.length) {
    if (!reading || !ASKS.has(reading.ask)) picked.push("Nothing asked of you");
    else if (f("onYou") < 0.5) picked.push("Not only on you");
    else picked.push("No rush");
  }
  return picked;
}

module.exports = { ASKS, MAX_SHIFT, STAKES, WEIGHTS, clip, featuresOf, habitValue, reasonsFor, scoreOf, strictness, weightsFor };
