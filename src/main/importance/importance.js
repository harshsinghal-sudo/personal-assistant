// The importance engine (PRD Phase 3 → Importance). It answers one question: would the
// user act on this, or be sorry to have missed it?
//   1. read.js: the model says what a message asks of them
//   2. features.js: that, plus who wrote, where, and how they usually answer, becomes a score
//   3. here: the score picks a shelf: "needs" (For you), "now" (worth an interruption),
//      "wait" (kept as one line) or "skip" (thanks, chatter)
//   4. learn(): what the user then does moves the weights, so the next ranking fits them
//      better. It's the method of Gmail's Priority Inbox: small steps, bigger ones when
//      the user says so themselves.
// How many are shown at once is a separate question, answered in awake/shelf.js.

const { ASKS, MAX_SHIFT, clip, featuresOf, habitValue, reasonsFor, scoreOf, strictness, weightsFor } = require("./features");
const { ImportanceStore } = require("./store");
const { MAX_ITEMS, readItems } = require("./read");
const { addWorkdays, localParts, sayTime } = require("../days");
const { overlap } = require("../memory/matters");

const HOUR = 60 * 60 * 1000;
/** At or above this chance, it goes to For you. */
const NEEDS = 0.5;
/** An interruption takes more than a high chance: see _interrupts. */
const NOW = 0.7;
/** How much a message must share with something on the plate to be about it. */
const SAME_SUBJECT = 0.3;
/** Below this, and asking nothing, it isn't even listed. */
const NOISE = 0.15;
/** The same person asking again after this long, with no answer in between, is chasing. */
const CHASING_AFTER_MS = HOUR;
/** Left alone for this many work days: a weak sign that it didn't matter. */
const UNTOUCHED_WORKDAYS = 2;

/** How far one outcome moves the weights (the Priority Inbox update's C). */
const STEP = { told: 0.5, missed: 0.3, acted: 0.1, untouched: 0.02 };
/** A guess this close to what happened teaches nothing. */
const CLOSE_ENOUGH = 0.15;

const URGENCY = { now: "now", today: "today", week: "later", none: "later" };

class Importance {
  /**
   * @param {{
   *   db: import("node:sqlite").DatabaseSync,
   *   profile?: { get: () => object, summary: () => string } | null,
   *   memory?: { notes: object, matters: object } | null,
   *   now?: () => number, timeZone?: () => string | undefined, log?: Function,
   * }} options
   */
  constructor({ db, profile = null, memory = null, now = Date.now, timeZone = () => undefined, log = () => {} }) {
    this.store = new ImportanceStore(db, { now });
    this.profile = profile;
    this.memory = memory;
    this.now = now;
    this.timeZone = timeZone;
    this.log = log;
  }

  // Ranking --------------------------------------------------------------------

  /**
   * Ranks new items. Without a model (or when it fails) `readings` stays empty and the
   * caller decides whether to try again later or rank on what code knows.
   * @returns {Promise<{ verdicts: object[], unread: number[] }>} a verdict per item, and
   *   the indexes the model said nothing about
   */
  async rank({ model, items, abortSignal }) {
    const about = this.profile?.summary() ?? "";
    const facts = (this.memory?.notes.list() ?? []).slice(0, 25).map((note) => note.text);
    const plate = (this.memory?.matters.open() ?? []).slice(0, 25);
    const readings = new Map();
    const batches = [];
    for (let offset = 0; model && offset < items.length; offset += MAX_ITEMS) batches.push(offset);
    await Promise.all(
      batches.map(async (offset) => {
        const batch = items.slice(offset, offset + MAX_ITEMS);
        try {
          const answer = await readItems({ model, items: batch, about, facts, plate, now: this.now(), timeZone: this.timeZone(), abortSignal });
          for (const [index, reading] of answer) readings.set(offset + index, reading);
        } catch (error) {
          this.log("Importance: reading failed", { items: batch.length, error: String(error?.message ?? error).slice(0, 200) });
        }
      })
    );
    const unread = items.map((_, index) => index).filter((index) => !readings.has(index));
    const context = this._context();
    return { verdicts: items.map((item, index) => this.verdict(item, readings.get(index) ?? null, context)), unread };
  }

  /** This user's weights: the defaults, what was learned, and how strict to be with them. */
  _weights() {
    const weights = weightsFor(this.store.shifts());
    weights.bias += strictness(this.store.usualRate(), this.store.totalAsked());
    return weights;
  }

  /** What's the same for every item in a batch. */
  _context() {
    const profile = this.profile?.get() ?? {};
    return {
      profile,
      weights: this._weights(),
      usual: this.store.usualRate(),
      threads: this.store.threads(),
      areaTerms: (profile.workAreas ?? []).flatMap((area) => [area.name, ...(area.terms ?? [])]),
    };
  }

  /**
   * One item's score, shelf and reasons.
   * @returns {{ score: number, lane: "now" | "needs" | "wait" | "skip", urgency: string, reasons: string[],
   *   gist: string, ask: string, matterId: number | null, settles: boolean, features: object }}
   */
  verdict(item, reading, context = this._context()) {
    const { profile, weights, usual, threads, areaTerms } = context;
    const groupKey = item.ref?.group ?? null;
    const whoId = item.whoId ?? item.whoEmail ?? null;
    const placeId = item.about?.placeId ?? null;
    const matter = this._onPlate(item, reading);
    if (reading && !matter) reading = { ...reading, plate: null };
    // Only a message that asks something can be asking again.
    const earlier = groupKey && (!reading || ASKS.has(reading.ask)) ? this.store.waitingIn(groupKey, item.at - CHASING_AFTER_MS) : [];
    const features = featuresOf(item, reading, {
      keyPeople: profile.keyPeople,
      priorityChannels: profile.priorityChannels,
      areaTerms,
      inThread: Boolean(groupKey && item.kind !== "dm" && threads.has(groupKey)),
      person: habitValue(this.store.rate("person", whoId, usual), usual),
      place: habitValue(this.store.rate("place", placeId, usual), usual),
      chasing: earlier.some((signal) => signal.whoId === whoId && Object.keys(signal.features).some((name) => ASKS.has(name))),
    });
    const score = scoreOf(features, weights);
    const asks = reading ? ASKS.has(reading.ask) : false;
    const rule = this.store.ruleFor(whoId, placeId);
    // What the user would be sorry to miss is shown whatever was learned.
    const serious = Boolean(reading && asks && reading.ifIgnored >= 3 && reading.onYou >= 2);
    let lane = score >= NEEDS || serious ? "needs" : "wait";
    if (lane === "needs" && score >= NOW && this._interrupts(reading, features)) lane = "now";
    if (rule?.effect === "show" && lane === "wait" && reading?.ask !== "none") lane = "needs";
    if (rule?.effect === "hide") lane = "wait";
    if (lane === "wait" && reading && !asks && (score < NOISE || reading.ask === "none")) lane = "skip";
    const up = lane === "needs" || lane === "now";
    const reasons = reasonsFor(features, weights, item, reading, { up, plate: matter?.what ?? null });
    if (rule) reasons.unshift(rule.effect === "show" ? `You asked to always see ${rule.name}` : `You asked for less from ${rule.name}`);
    return {
      score,
      lane,
      urgency: URGENCY[reading?.by] ?? "later",
      reasons: reasons.slice(0, 3),
      gist: reading?.gist ?? "",
      ask: reading?.ask ?? "none",
      matterId: matter?.id ?? null,
      openId: this._sameThing(item, reading),
      settles: reading?.settles === true,
      read: Boolean(reading),
      features,
    };
  }

  /** Worth breaking into someone's day: it can't wait, and real harm or a key person hangs on it. */
  _interrupts(reading, features) {
    return reading?.by === "now" && (reading.ifIgnored >= 3 || (reading.ifIgnored >= 2 && Boolean(features.keyPerson)));
  }

  /**
   * The open card a message is about. When it asks something, the two must share words
   * too: a second question taken for the first would push the first one off the page.
   */
  _sameThing(item, reading) {
    const card = reading?.open ? item.open?.find((brief) => brief.id === reading.open) : null;
    if (!card) return null;
    if (reading.settles && !ASKS.has(reading.ask)) return card.id;
    const first = String(item.who ?? "").split(" ")[0];
    const bare = (text) => (first ? text.replaceAll(first, "") : text);
    return overlap(bare(card.title), bare(reading.gist)) >= SAME_SUBJECT ? card.id : null;
  }

  /**
   * The thing on the plate the model says a message is about, if it really is: the same
   * person or conversation, or words in common.
   */
  _onPlate(item, reading) {
    const matter = reading?.plate ? this.memory?.matters.get(reading.plate) : null;
    if (!matter || matter.status !== "open") return null;
    const same =
      (matter.whoId && matter.whoId === item.whoId) ||
      (matter.ref?.group && matter.ref.group === item.ref?.group) ||
      overlap(matter.what, `${item.text} ${item.context ?? ""} ${reading.gist}`) >= SAME_SUBJECT;
    return same ? matter : null;
  }

  /**
   * An invitation, from what the calendar says alone: a few people waiting on the answer
   * matter more than one more repeating group meeting.
   */
  invite(item) {
    const { keyPeople = [] } = this.profile?.get() ?? {};
    const about = item.about ?? {};
    const now = this.now();
    const who = String(item.who ?? "").trim().toLowerCase();
    const key = keyPeople.some((person) => who && person.name.trim().toLowerCase() === who);
    const soon = item.at - now <= 24 * HOUR;
    const score = clip(0.35 + (about.small ? 0.2 : 0) + (soon ? 0.1 : 0) + (key ? 0.25 : 0) - (about.recurring ? 0.2 : 0) - (about.big ? 0.15 : 0), 0, 1);
    const tz = this.timeZone();
    const today = localParts(item.at, tz).date === localParts(now, tz).date;
    return {
      score,
      lane: score >= NEEDS ? "needs" : "wait",
      urgency: today ? "today" : "later",
      reasons: [
        key ? "One of your key people" : null,
        about.small ? "A small meeting: they're waiting on you" : null,
        about.recurring ? "Repeating meeting" : null,
        about.big ? `${about.guests} people invited` : null,
        sayTime(item.at, tz),
      ].filter(Boolean),
    };
  }

  /** Remembers a ranked item's numbers, so what the user does next can teach something. */
  remember(item, verdict) {
    const whoId = item.whoId ?? item.whoEmail ?? null;
    const placeId = item.about?.placeId ?? null;
    this.store.saveSignal({
      key: item.key,
      source: item.source,
      groupKey: item.ref?.group ?? null,
      whoId,
      placeId,
      features: verdict.features,
      score: verdict.score,
      lane: verdict.lane,
      at: item.at || this.now(),
    });
    if (ASKS.has(verdict.ask) && !item.about?.bot) {
      this.store.addHabit("person", whoId, { name: item.who, asked: 1, at: this.now() });
      this.store.addHabit("place", placeId, { name: item.place, asked: 1, at: this.now() });
    }
  }

  // Learning -------------------------------------------------------------------

  /**
   * The user did something (1) or nothing (0) about an item.
   * @param {string} key
   * @param {0 | 1} label
   * @param {"told" | "acted" | "untouched"} how told: they said so themselves
   */
  learn(key, label, how) {
    const signal = this.store.signal(key);
    if (!signal) return false;
    // Their word beats a guess from what they did, and they may change their mind.
    // Anything else counts once.
    if (signal.label !== null && !(how === "told" && (signal.labelFrom !== "told" || signal.label !== label))) return false;
    const heldBack = signal.lane === "wait" || signal.lane === "skip";
    const step = how === "told" ? STEP.told : label === 0 ? STEP.untouched : heldBack ? STEP.missed : STEP.acted;
    this._nudge(signal.features, label, step);
    const weight = how === "told" ? 2 : 1;
    for (const [kind, id] of [["person", signal.whoId], ["place", signal.placeId]]) {
      if (label === 1) this.store.addHabit(kind, id, { answered: weight, asked: how === "told" ? weight : 0 });
      else if (how === "told") this.store.addHabit(kind, id, { asked: weight });
    }
    this.store.label(key, label, how);
    return true;
  }

  /** Whether a ranked message asked something of the user. */
  asked(key) {
    return Object.keys(this.store.signal(key)?.features ?? {}).some((name) => ASKS.has(name));
  }

  /** Everything learn() is about to change for an item, so the user can take it back. */
  before(key) {
    const signal = this.store.signal(key);
    return signal ? { signal, shifts: this.store.shifts(), habits: this.store.habitRows([["person", signal.whoId], ["place", signal.placeId]]) } : null;
  }

  /** Puts back what before() saw. */
  takeBack(earlier) {
    if (!earlier) return;
    this.store.unlabel(earlier.signal);
    this.store.saveShifts(earlier.shifts);
    this.store.putHabits(earlier.habits);
  }

  /** One passive-aggressive step: just enough, spread over the features that made the score. */
  _nudge(features, label, c) {
    const shifts = this.store.shifts();
    const error = label - scoreOf(features, this._weights());
    if (Math.abs(error) <= CLOSE_ENOUGH) return;
    const size = Object.values(features).reduce((sum, value) => sum + value * value, 0);
    const step = (Math.sign(error) * (Math.abs(error) - CLOSE_ENOUGH)) / (size + 1 / (2 * c));
    for (const [name, value] of Object.entries(features)) {
      shifts[name] = Math.round(clip((shifts[name] ?? 0) + step * value, -MAX_SHIFT, MAX_SHIFT) * 10_000) / 10_000;
    }
    this.store.saveShifts(shifts);
  }

  /**
   * The user wrote these themselves: whatever was waiting in those conversations is
   * answered, and they're now part of those threads.
   * @param {{ group: string, at: number }[]} sent
   */
  answered(sent) {
    const latest = new Map();
    for (const { group, at } of sent) latest.set(group, Math.max(latest.get(group) ?? 0, at));
    for (const [group, at] of latest) {
      for (const signal of this.store.waitingIn(group, at)) this.learn(signal.key, 1, "acted");
    }
    this.store.addThreads([...latest.keys()]);
  }

  /** What the user replied to before it was even ranked: nothing says more about who matters. */
  quicklyAnswered(messages) {
    for (const { who, whoId, place, placeId } of messages) {
      this.store.addHabit("person", whoId, { name: who, asked: 1, answered: 1 });
      this.store.addHabit("place", placeId, { name: place, asked: 1, answered: 1 });
    }
  }

  /** Whether something from then has been left alone long enough to say it didn't matter. */
  untouched(at) {
    return addWorkdays(at, UNTOUCHED_WORKDAYS, this.timeZone()) <= this.now();
  }

  settleUntouched() {
    for (const signal of this.store.untouchedSince(this.now() - UNTOUCHED_WORKDAYS * 24 * HOUR)) {
      if (this.untouched(signal.createdAt)) this.learn(signal.key, 0, "untouched");
    }
  }

  prune() {
    this.settleUntouched();
    this.store.prune();
  }

  // For the Memory page ----------------------------------------------------------

  /** What it has learned, in terms the user can check. */
  overview() {
    const usual = this.store.usualRate();
    const known = (kind) => this.store.habits(kind).map((habit) => ({ ...habit, rate: this.store.rate(kind, habit.id, usual) }));
    const people = known("person");
    const places = known("place");
    const often = (list) => list.filter((h) => h.name && h.rate >= Math.max(0.5, usual)).sort((a, b) => b.rate - a.rate || b.asked - a.asked);
    const rarely = (list) => list.filter((h) => h.name && h.rate < Math.min(0.35, usual)).sort((a, b) => a.rate - b.rate || b.asked - a.asked);
    const slim = (h) => ({ id: h.id, name: h.name, asked: Math.round(h.asked), answered: Math.round(h.answered) });
    return {
      people: { often: often(people).slice(0, 8).map(slim), rarely: rarely(people).slice(0, 8).map(slim) },
      places: { often: often(places).slice(0, 6).map(slim), rarely: rarely(places).slice(0, 6).map(slim) },
      rules: this.store.rules(),
      usual: { rate: usual, asked: Math.round(this.store.totalAsked()) },
      record: this.store.record(this.now() - 14 * 24 * HOUR),
      corrections: this.store.db.prepare("SELECT COUNT(*) AS n FROM signals WHERE label_from = 'told'").get().n,
    };
  }
}

module.exports = { Importance, NEEDS, NOISE, NOW };
