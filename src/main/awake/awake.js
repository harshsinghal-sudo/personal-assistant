// Awake mode (PRD Phase 2 and Phase 3 → Importance): while the Mac is awake, watch Slack,
// Gmail and Google Calendar, work out what matters to the user (importance/), keep a
// short list of it with the next step drafted, and tell them only what can't wait.
// Nothing is sent until they press a button.

const { BriefStore } = require("./briefs");
const { Toolbox } = require("./toolbox");
const { arrange } = require("./shelf");
const { trackCommitments } = require("./commitments");
const {
  calendarItems,
  describeEvent,
  gmailItems,
  listEventsSplit,
  nextPage,
  parseSlackSearch,
  readableSlack,
  seriesOf,
  slackGroup,
  slackItems,
} = require("./sources");
const { prepareBrief, plainBrief } = require("./prepare");
const { goBrief, checkSlackReply, slackCanSend } = require("./act");
const { composeDigest, digestDue, digestFacts } = require("./digest");
const { Importance } = require("../importance/importance");
const { learnFromHistory } = require("../importance/history");
const { profileFromSlack } = require("../memory/profile");
const { addWorkdays, localParts, sayTime, startOfLocalDay } = require("../days");

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const TICK_MS = 30 * 1000;
const FIRST_CHECK_DELAY_MS = 15 * 1000;
const FIRST_LOOKBACK_MS = 12 * HOUR;
const MAX_LOOKBACK_MS = 24 * HOUR;
const SLACK_OVERLAP_S = 5 * 60;
const GMAIL_OVERLAP_S = 10 * 60;
/** After a night away there can be more than one page of messages. */
const SLACK_PAGES = 4;
const SLACK_RESULT_CHARS = 60_000;
const CALENDAR_EVERY_MS = 30 * MINUTE;
const CALENDAR_AHEAD_MS = 30 * HOUR;
const RESTRICTED_CACHE_MS = 6 * HOUR;
const PREPARE_PER_CHECK = 4;
const PREPARE_PER_HOUR = 30;
const PREPARE_TIMEOUT_MS = 90 * 1000;
const READ_TIMEOUT_MS = 45 * 1000;
/** After this many checks without a reading, code ranks on what it knows. */
const READ_TRIES = 3;
const TIDY_EVERY_MS = HOUR;
const FOLLOWUP_RETRY_MS = 15 * MINUTE;
/** A line under "Can wait" goes away after this many work days. */
const WAIT_WORKDAYS = 3;
/** A failed look at the past is tried again after this long, and at most this often. */
const HISTORY_RETRY_MS = 6 * HOUR;
const HISTORY_TRIES = 4;
const LINES_KEPT = 6;
const CONVERSATIONS_KEPT = 300;

const SOURCE_NAMES = { slack: "Slack", gmail: "Gmail", calendar: "Calendar" };
const MESSAGES = new Set(["slack", "gmail"]);
const URGENCIES = ["now", "today", "later", "fyi"];

function errorText(error) {
  return String(error?.message ?? error ?? "failed").replace(/\s+/g, " ").slice(0, 200);
}

/** The less pressing of two urgencies: a closer look can calm something down, not wind it up. */
function calmer(a, b) {
  return URGENCIES[Math.max(URGENCIES.indexOf(a), URGENCIES.indexOf(b), 0)];
}

/** A brief as an item again, for one whose message text went with a restart. */
function itemFromBrief(brief) {
  const ref = brief.ref ?? {};
  return {
    key: brief.key,
    source: brief.source,
    kind: brief.source === "gmail" ? "email" : ref.isDm ? "dm" : "mention",
    who: brief.who,
    whoEmail: brief.source === "gmail" ? ref.from : undefined,
    place: brief.place,
    at: brief.eventAt,
    text: "",
    gist: brief.title,
    ref,
  };
}

class Awake {
  /**
   * @param {{
   *   db: import("node:sqlite").DatabaseSync,
   *   manager: object,
   *   getModel: () => Promise<import("ai").LanguageModel> | import("ai").LanguageModel,
   *   getSettings: () => object,
   *   profile?: { get: () => object, summary: () => string } | null,
   *   memory?: import("../memory/memory").Memory | null,
   *   notify?: (note: { title: string, body: string, briefId?: number }) => void,
   *   onChange?: (state: object) => void,
   *   onToolResult?: (result: object) => void,
   *   copy?: (text: string) => void,
   *   open?: (url: string) => void,
   *   log?: (message: string, meta?: object) => void,
   *   now?: () => number,
   *   timeZone?: () => string,
   *   pause?: ((ms: number) => Promise<void>) | null,   between pages when reading the past; tests skip it
   * }} options
   */
  constructor({
    db,
    manager,
    getModel,
    getSettings,
    profile = null,
    memory = null,
    notify = () => {},
    onChange = () => {},
    onToolResult,
    copy = () => {},
    open = () => {},
    log = () => {},
    now = Date.now,
    timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    pause = null,
  }) {
    this.pause = pause;
    this.briefs = new BriefStore(db, { now });
    this.importance = new Importance({ db, profile, memory, now, timeZone, log });
    this.memory = memory;
    this.manager = manager;
    this.toolbox = new Toolbox(manager, { log });
    this.getModel = getModel;
    this.getSettings = getSettings;
    this.profile = profile;
    this.notify = notify;
    this.onChange = onChange;
    this.onToolResult = onToolResult;
    this.copy = copy;
    this.open = open;
    this.log = log;
    this.now = now;
    this.timeZone = timeZone;
    this.timer = null;
    this.running = null;
    this.preparing = null;
    this.lastRun = { slack: 0, gmail: 0, calendar: 0 };
    this.lastCheck = null;
    this.lastTidy = 0;
    this.sources = {};
    this.modelError = null;
    this.alertsPausedUntil = 0;
    this.readTries = 0;
    this.ownTries = 0;
    /** Message text is only ever held here, in memory, until its brief is prepared. */
    this.items = new Map();
    /** @type {Map<string, { ts: string, who: string, text: string }[]>} the last lines of each conversation */
    this.recent = new Map();
    this.prepared = [];
    // Restricted slots are kept across restarts (times only, no event details), so a
    // restart doesn't spend its calendar calls finding them again (D21).
    const saved = this.briefs.getState("calendar:restricted");
    this.calendar = {
      events: [],
      restricted: Array.isArray(saved?.slots) ? saved.slots.filter((slot) => Number.isFinite(slot?.start) && Number.isFinite(slot?.end)) : [],
      fetchedAt: 0,
      restrictedAt: Number.isFinite(saved?.at) ? saved.at : 0,
    };
    this.slackMe = null;
    this.learning = null;
    /** The user's last "Not important" or "This matters", until the next one. */
    this.lastWord = null;
    this.stopped = false;
  }

  // Running --------------------------------------------------------------------

  start() {
    if (this.timer) return;
    // Left "preparing" by an earlier run: it's looked into again when its turn comes.
    for (const source of ["slack", "gmail", "calendar"]) {
      for (const brief of this.briefs.active(source)) {
        if (brief.status === "preparing") this.briefs.update(brief.id, { status: "open" });
      }
    }
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    this.firstTimer = setTimeout(() => void this.tick(), FIRST_CHECK_DELAY_MS);
    this.firstTimer.unref?.();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.firstTimer);
    this.timer = null;
  }

  /** The Mac woke or was unlocked: catch up now. */
  onResume() {
    void this.tick({ force: true });
  }

  /** Runs one check unless one is running. force: every source, whatever its interval. */
  tick({ force = false } = {}) {
    if (this.running) return this.running;
    const settings = this.getSettings();
    this.running = this._check({ force, settings })
      .catch((error) => this.log("Awake: check failed", { error: errorText(error) }))
      .finally(() => {
        this.running = null;
        this._changed();
      });
    this._changed();
    return this.running;
  }

  checkNow() {
    return this.tick({ force: true });
  }

  pauseAlerts(ms) {
    this.alertsPausedUntil = ms > 0 ? this.now() + ms : 0;
    this._changed();
  }

  // State for the windows and the tray ------------------------------------------

  state() {
    const settings = this.getSettings();
    const every = this._intervals(settings);
    const next = this.lastCheck && settings.awake ? this.lastCheck + every.slack : null;
    const scopes = this.toolbox.grantedScopes("slack");
    return {
      enabled: Boolean(settings.awake),
      checking: Boolean(this.running),
      lastCheck: this.lastCheck,
      nextCheck: next,
      alertsPausedUntil: this.alertsPausedUntil > this.now() ? this.alertsPausedUntil : null,
      sources: this.sources,
      modelError: this.modelError,
      openCount: this.shelves().top.length,
      slackSend: {
        wanted: Boolean(settings.slackSend),
        granted: Array.isArray(scopes) ? scopes.includes("chat:write") : null,
      },
    };
  }

  /** The For you page, in order: what matters now, what's next, what can wait. */
  shelves() {
    return arrange(this.briefs.list(), { max: this.getSettings().attentionMax ?? 5, now: this.now() });
  }

  _changed() {
    try {
      this.onChange(this.state());
    } catch (error) {
      this.log("Awake: change listener failed", { error: errorText(error) });
    }
  }

  _intervals(settings) {
    const minutes = Math.min(30, Math.max(2, Number(settings.awakeEveryMinutes) || 3));
    return { slack: minutes * MINUTE, gmail: Math.max(5, minutes) * MINUTE, calendar: CALENDAR_EVERY_MS };
  }

  _source(name, patch) {
    this.sources[name] = { ...(this.sources[name] ?? {}), ...patch };
  }

  // One check ------------------------------------------------------------------

  async _check({ force, settings }) {
    const started = this.now();
    const fresh = [];
    // Local work first: it needs no network.
    for (const brief of this.briefs.wakeSnoozed()) {
      this.briefs.update(brief.id, { lane: "needs", score: 1, reasons: ["You asked to be reminded"] });
      fresh.push({ id: brief.id, reminder: true });
    }
    let model = null;
    try {
      model = await this.getModel();
      this.modelError = null;
    } catch (error) {
      this.modelError = error?.code === "NO_KEY" ? "Add your OpenRouter key in Settings → Answers." : errorText(error);
    }
    const every = this._intervals(settings);
    // Watching is off: reminders and reply checks the user set still come due.
    const watching = Boolean(settings.awake);
    const due = {
      slack: watching && settings.watchSlack !== false && (force || started - this.lastRun.slack >= every.slack),
      gmail: watching && settings.watchGmail !== false && (force || started - this.lastRun.gmail >= every.gmail),
      calendar: watching && settings.watchCalendar !== false && (force || started - this.lastRun.calendar >= every.calendar),
    };
    const anyDue = due.slack || due.gmail || due.calendar;
    if (anyDue || this.briefs.dueFollowups().length) await this.toolbox.refresh();

    fresh.push(...(await this._followups()));

    // Without a model nothing can be read, so new messages wait (their cursors stay).
    if (model && (due.slack || due.gmail)) {
      const found = [];
      if (due.slack) found.push(await this._slack(started, model, settings));
      if (due.gmail) found.push(await this._gmail(started));
      fresh.push(...(await this._rank(model, found)));
    }
    if (watching && (anyDue || force)) fresh.push(...(await this._raisePlate()));
    if (due.calendar) await this._calendar(started);
    if (watching && settings.watchCalendar !== false) await this._calendarBriefs(model);
    if (model && watching) {
      const digest = await this._digestIfDue(model, settings);
      if (digest) fresh.push({ id: digest.id });
    }
    this._tidy(started);
    this.lastCheck = started;
    // What can't wait is looked into first, and the user told, before the rest.
    if (watching) await this._prepareTop(model, { only: "now" });
    this._alert(fresh, settings);
    if (watching) await this._prepareTop(model);
    if (model && watching && settings.watchSlack !== false) void this._learnFromPast();
  }

  /** Lets go of what stopped mattering, so the page never fills up with old things. */
  _tidy(started) {
    for (const id of this.briefs.expired()) {
      this.briefs.expire(id);
      this.items.delete(id);
    }
    if (started - this.lastTidy < TIDY_EVERY_MS) return;
    this.lastTidy = started;
    for (const brief of this.briefs.open()) {
      // Left alone for two work days: it wasn't that important after all.
      if (MESSAGES.has(brief.source) && brief.lane !== "wait" && brief.score !== 1 && this.importance.untouched(brief.createdAt)) {
        this.briefs.update(brief.id, { lane: "wait", reasons: ["You left it for two days"], expiresAt: this._waitUntil() });
        this.items.delete(brief.id);
      } else if (brief.source === "digest" && localParts(brief.createdAt, this.timeZone()).date !== localParts(started, this.timeZone()).date) {
        this.briefs.expire(brief.id);
      } else if (brief.lane === "wait" && !brief.expiresAt && !brief.key.startsWith("cal:invite:")) {
        this.briefs.update(brief.id, { expiresAt: this._waitUntil() });
      }
    }
    this.briefs.prune();
    this.importance.prune();
    this.memory?.prune();
  }

  _waitUntil() {
    return addWorkdays(this.now(), WAIT_WORKDAYS, this.timeZone());
  }

  // Slack ----------------------------------------------------------------------

  /** The user's Slack id: About me, else their own Slack profile (once). */
  async _me() {
    const fromProfile = this.profile?.get()?.you?.slackUserId;
    if (fromProfile) return fromProfile;
    if (this.slackMe) return this.slackMe;
    const result = await this.toolbox.call("slack", "slack_read_user_profile", { response_format: "detailed" }, { maxChars: 4_000 });
    if (result.ok && !result.isError) this.slackMe = profileFromSlack(result.text).slackUserId || null;
    return this.slackMe;
  }

  /** One Slack search, following its pages. */
  async _searchSlack(args, pages = SLACK_PAGES) {
    const messages = [];
    let cursor = null;
    let server = "slack";
    for (let page = 0; page < pages; page++) {
      const result = await this.toolbox.call(
        "slack",
        "slack_search_public_and_private",
        { sort: "timestamp", limit: 20, response_format: "detailed", include_context: false, natural_language_query: "", ...args, ...(cursor ? { cursor } : {}) },
        { maxChars: SLACK_RESULT_CHARS }
      );
      if (!result.ok || result.isError) {
        if (page) break;
        return { ok: false, error: errorText(result.error ?? result.text), messages: [] };
      }
      server = result.server ?? server;
      const found = parseSlackSearch(result.text);
      messages.push(...found);
      cursor = nextPage(result.text);
      if (!cursor || found.length < 20) break;
    }
    return { ok: true, messages, server };
  }

  /**
   * What's new in Slack.
   * @returns {Promise<{ items: object[], commit: () => void }>} commit moves the cursor on,
   *   once the items have been ranked
   */
  async _slack(started, model, settings) {
    const nothing = { items: [], commit: () => {} };
    if (!this.toolbox.has("slack", "slack_search_public_and_private")) {
      this._source("slack", { status: this.toolbox.status("slack") ?? "off", error: this.toolbox.status("slack") ? "Slack isn't ready" : "Sign in to Slack in Settings → Tool servers" });
      return nothing;
    }
    const me = await this._me();
    if (!me) {
      this._source("slack", { status: "error", error: "Add your Slack user ID in Settings → About me" });
      return nothing;
    }
    const saved = this.briefs.getState("cursor:slack");
    const since = Math.max(saved ?? (started - FIRST_LOOKBACK_MS) / 1000, (started - MAX_LOOKBACK_MS) / 1000);
    const after = String(Math.floor(since - SLACK_OVERLAP_S));
    const day = new Date((Number(after) - 86_400) * 1000).toISOString().slice(0, 10);
    const [mentions, dms, mine] = await Promise.all([
      this._searchSlack({ after, keywords: [`<@${me}>`] }),
      this._searchSlack({ after, filters: `after:${day}`, channel_types: "im,mpim" }),
      this._searchSlack({ after, filters: `from:<@${me}> after:${day}` }),
    ]);
    const failed = [mentions, dms].find((r) => !r.ok);
    if (failed) {
      this._source("slack", { status: "error", error: failed.error });
      return nothing;
    }
    const messages = [...mentions.messages, ...dms.messages];
    const own = mine.messages;
    this._hear([...messages, ...own], me);
    const profile = this.profile?.get() ?? {};
    const { items, seen, answered } = slackItems({ messages, mine: own, me, muted: profile.mutedChannels ?? [], account: mentions.server ?? "slack" });
    this.importance.quicklyAnswered(answered.filter((message) => !this.briefs.has(message.key)));
    for (const entry of seen) this.briefs.markSeen(entry.key, "slack", entry.at);
    this._answeredInSlack(own);
    if (settings.trackPromises !== false) await this._trackOwn(model, own, me, started);
    this.lastRun.slack = started;
    this._source("slack", { status: "ok", error: null, lastOk: started });
    return {
      items: items.filter((item) => !this.briefs.has(item.key)).map((item) => ({ ...item, context: this._before(item.ref.group, item.sinceTs) })),
      commit: () => this.briefs.setState("cursor:slack", Math.floor(started / 1000)),
    };
  }

  /** Keeps each conversation's last lines in memory only, so "any update?" makes sense. */
  _hear(messages, me) {
    for (const message of messages) {
      const group = slackGroup(message);
      const lines = this.recent.get(group) ?? [];
      if (lines.some((line) => line.ts === message.ts)) continue;
      lines.push({ ts: message.ts, who: message.fromId === me ? "You" : message.fromName, text: readableSlack(message.text).slice(0, 300) });
      lines.sort((a, b) => Number(a.ts) - Number(b.ts));
      this.recent.delete(group);
      this.recent.set(group, lines.slice(-LINES_KEPT));
    }
    while (this.recent.size > CONVERSATIONS_KEPT) this.recent.delete(this.recent.keys().next().value);
  }

  _before(group, ts) {
    return (this.recent.get(group) ?? [])
      .filter((line) => Number(line.ts) < Number(ts))
      .slice(-3)
      .map((line) => `${line.who}: ${line.text}`)
      .join("\n");
  }

  /** What the user answered in Slack themselves is done, and says what matters to them. */
  _answeredInSlack(own) {
    if (!own.length) return;
    this.importance.answered(own.map((m) => ({ group: slackGroup(m), at: Math.round(Number(m.ts) * 1000) })));
    for (const brief of this.briefs.active("slack")) {
      const ref = brief.ref ?? {};
      const answered = own.some(
        (m) =>
          m.channelId === ref.channel &&
          Number(m.ts) > Number(ref.ts) &&
          (ref.isDm && !ref.threadTs ? true : (m.threadTs ?? m.ts) === (ref.threadTs ?? ref.ts))
      );
      if (answered) this._finish(brief.id, "You replied in Slack");
    }
  }

  /**
   * Once, in the background: a month of who the user answered. Later checks go on
   * meanwhile. again: the user asked for it.
   */
  _learnFromPast({ again = false } = {}) {
    if (this.learning) return this.learning;
    const state = this.briefs.getState("importance:history") ?? { status: "none", tries: 0, at: 0 };
    const due = again || (state.status !== "done" && state.tries < HISTORY_TRIES && this.now() - state.at > HISTORY_RETRY_MS);
    if (!due || !this.toolbox.has("slack", "slack_search_public_and_private")) return null;
    this.learning = (async () => {
      const me = await this._me();
      if (!me) return;
      const result = await learnFromHistory({
        search: (args) => this.toolbox.call("slack", "slack_search_public_and_private", args, { maxChars: SLACK_RESULT_CHARS }),
        me,
        store: this.importance.store,
        now: this.now,
        ...(this.pause ? { pause: this.pause } : {}),
        stopped: () => this.stopped,
      });
      if (this.stopped) return;
      this.briefs.setState("importance:history", {
        status: result.ok ? "done" : "failed",
        tries: state.tries + 1,
        at: this.now(),
        messages: result.messages,
        people: result.people,
      });
      this.log("Importance: learned from the past", { ok: result.ok, messages: result.messages, people: result.people, ...(result.error ? { error: errorText(result.error) } : {}) });
    })()
      .catch((error) => this.log("Importance: couldn't read the past", { error: errorText(error) }))
      .finally(() => {
        this.learning = null;
        this._changed();
      });
    return this.learning;
  }

  /** Promises the user made in what they just sent, and what they now wait on. */
  async _trackOwn(model, own, me, started) {
    if (!this.memory) return;
    const since = this.briefs.getState("cursor:own");
    if (since === null) {
      this.briefs.setState("cursor:own", started / 1000);
      return;
    }
    const messages = own.filter((m) => Number(m.ts) > since).sort((a, b) => Number(a.ts) - Number(b.ts));
    if (!messages.length) return;
    try {
      const { added, closed } = await trackCommitments({
        model,
        messages,
        me,
        matters: this.memory.matters,
        before: (m) => this._before(slackGroup(m), m.ts),
        now: this.now(),
        timeZone: this.timeZone(),
        abortSignal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
      if (closed.length) this._syncPlate();
      if (added.length || closed.length) this.log("Awake: plate changed", { added: added.length, closed: closed.length });
    } catch (error) {
      this.log("Awake: couldn't read for promises", { error: errorText(error) });
      if (++this.ownTries < READ_TRIES) return;
    }
    this.ownTries = 0;
    this.briefs.setState("cursor:own", Number(messages.at(-1).ts));
  }

  // Gmail ----------------------------------------------------------------------

  /** What's new in Gmail; commit as in _slack. */
  async _gmail(started) {
    const nothing = { items: [], commit: () => {} };
    if (!this.toolbox.has("gmail", "search_threads")) {
      const status = this.toolbox.status("gmail");
      this._source("gmail", { status: status ?? "off", error: status ? "Gmail isn't ready" : "Sign in to Google Workspace in Settings → Tool servers" });
      return nothing;
    }
    const saved = this.briefs.getState("cursor:gmail");
    const since = Math.max(saved ?? (started - FIRST_LOOKBACK_MS) / 1000, (started - MAX_LOOKBACK_MS) / 1000);
    const after = Math.floor(since - GMAIL_OVERLAP_S);
    const result = await this.toolbox.call(
      "gmail",
      "search_threads",
      {
        query: `in:inbox after:${after} -category:promotions -category:social -category:forums -category:updates`,
        pageSize: 20,
        view: "THREAD_VIEW_SUMMARY",
      },
      { maxChars: 40_000 }
    );
    if (!result.ok || result.isError) {
      this._source("gmail", { status: "error", error: errorText(result.error ?? result.text) });
      return nothing;
    }
    let structured = result.structured;
    if (!structured) {
      try {
        structured = JSON.parse(result.text);
      } catch {
        structured = null;
      }
    }
    const { items, seen, answered } = gmailItems(structured, { account: result.server ?? "gmail" });
    for (const entry of seen) this.briefs.markSeen(entry.key, "gmail", entry.at);
    if (answered.length) this.importance.answered(answered.map((threadId) => ({ group: `gmail:${threadId}`, at: started })));
    for (const brief of this.briefs.active("gmail")) {
      if (answered.includes(brief.ref?.threadId)) this._finish(brief.id, "You replied by email");
    }
    this.lastRun.gmail = started;
    this._source("gmail", { status: "ok", error: null, lastOk: started });
    return {
      items: items.filter((item) => !this.briefs.has(item.key)),
      commit: () => this.briefs.setState("cursor:gmail", Math.floor(started / 1000)),
    };
  }

  // Calendar -------------------------------------------------------------------

  async _calendar(started) {
    if (!this.toolbox.has("google-calendar", "list_events")) {
      const status = this.toolbox.status("google-calendar");
      this._source("calendar", { status: status ?? "off", error: status ? "Calendar isn't ready" : "Sign in to Google Workspace in Settings → Tool servers" });
      return;
    }
    const tz = this.timeZone();
    if (started - this.calendar.restrictedAt > RESTRICTED_CACHE_MS) {
      this.calendar.restricted = [];
      this.calendar.restrictedAt = started;
    }
    try {
      const { events: fetched, restricted, unexplored } = await listEventsSplit(
        (args) => this.toolbox.call("google-calendar", "list_events", args, { maxChars: 60_000 }),
        startOfLocalDay(started, tz),
        started + CALENDAR_AHEAD_MS,
        { known: this.calendar.restricted }
      );
      // What the last run saw in windows this run didn't get to stays until it does.
      const inUnexplored = (event) => {
        const at = Date.parse(event.start?.dateTime ?? event.start?.date ?? "");
        return unexplored.some((slot) => at >= slot.start && at < slot.end);
      };
      const fetchedIds = new Set(fetched.map((event) => event.id));
      const kept = (this.calendar.events ?? []).filter((event) => !fetchedIds.has(event.id) && inUnexplored(event));
      const events = [...fetched, ...kept];
      this.calendar = { ...this.calendar, events, restricted, fetchedAt: started };
      this.briefs.setState("calendar:restricted", { at: this.calendar.restrictedAt, slots: restricted });
      this.lastRun.calendar = started;
      this._source("calendar", {
        status: "ok",
        error: null,
        lastOk: started,
        note: restricted.length ? `${restricted.length} time slot${restricted.length > 1 ? "s" : ""} hidden by your company's policy` : null,
      });
      this._closeInvites(events, unexplored, started, tz);
    } catch (error) {
      this._source("calendar", { status: "error", error: errorText(error) });
    }
  }

  /** Invitations answered in Calendar are done; ones whose time has passed go away. */
  _closeInvites(events, unexplored, started, tz) {
    for (const brief of this.briefs.active("calendar")) {
      if (!brief.key.startsWith("cal:invite:")) continue;
      const { eventId, series = null, start = 0 } = brief.ref ?? {};
      if (unexplored.some((slot) => start >= slot.start && start < slot.end)) continue;
      const same = events.filter((event) => (series ? seriesOf(event) === series : event.id === eventId)).map((event) => describeEvent(event, tz));
      if (same.some((info) => info.response === "needsAction" && info.start > started)) continue;
      if (same.some((info) => info.response && info.response !== "needsAction")) this._finish(brief.id, "Answered in Calendar");
      else if (start < started) this.briefs.expire(brief.id);
    }
  }

  /** Invitations, and meetings starting soon that turn out to have something to prepare. */
  async _calendarBriefs(model) {
    for (const item of calendarItems(this.calendar.events, { now: this.now(), timeZone: this.timeZone() })) {
      if (this.briefs.has(item.key)) continue;
      const base = { who: item.who, place: item.place, link: item.link, ref: item.ref, expiresAt: item.expiresAt };
      if (item.kind === "invite") {
        this.briefs.create({ key: item.key, source: "calendar", status: "open", eventAt: item.at, ...plainBrief(item), ...base, ...this.importance.invite(item) });
        continue;
      }
      if (!model || !this._canPrepare()) continue;
      // Calendar already says when a meeting starts. It's only worth a place here when a
      // look at the related threads, mail and files finds something to have ready.
      this.briefs.markSeen(item.key, "calendar", item.at);
      const content = await this._prepare(model, item);
      const brief = this.briefs.byKey(item.key);
      if (!content?.needed || !brief) continue;
      this.briefs.update(brief.id, { ...content, ...base, status: "open", urgency: "today", lane: "needs", score: 0.6, reasons: ["Something to have ready"], preparedAt: this.now() });
    }
  }

  // Ranking --------------------------------------------------------------------

  /**
   * Ranks what's new and puts each thing where it belongs.
   * @returns {Promise<{ id: number }[]>} the briefs that need the user
   */
  async _rank(model, sources) {
    const items = sources.flatMap((source) => source.items).map((item) => ({ ...item, open: this._openIn(item).slice(0, 4).map(({ id, title }) => ({ id, title })) }));
    const placed = [];
    if (items.length) {
      const { verdicts, unread } = await this.importance.rank({ model, items, abortSignal: AbortSignal.timeout(READ_TIMEOUT_MS) });
      // Unread items are tried again at the next check. When that keeps failing they're
      // ranked on what code knows, which puts most under "can wait": a broken model must
      // never turn into a page where everything is urgent.
      const again = unread.length > 0 && ++this.readTries < READ_TRIES;
      if (!again) this.readTries = 0;
      items.forEach((item, index) => {
        if (again && unread.includes(index)) return;
        const brief = this._place(item, verdicts[index]);
        if (brief && brief.lane !== "wait") placed.push({ id: brief.id });
      });
      this.log("Awake: ranked", {
        items: items.length,
        unread: unread.length,
        ...Object.fromEntries(["now", "needs", "wait", "skip"].map((lane) => [lane, verdicts.filter((v) => v.lane === lane).length])),
      });
      if (again) return placed;
    }
    for (const source of sources) source.commit();
    return placed;
  }

  /** Open briefs from the same conversation or email thread. */
  _openIn(item) {
    const group = item.ref?.group;
    return group ? this.briefs.active(item.source).filter((brief) => brief.ref?.group === group) : [];
  }

  _place(item, verdict) {
    this.importance.remember(item, verdict);
    const asks = ["decide", "do", "answer"].includes(verdict.ask);
    const older = this._openIn(item);
    const about = older.find((brief) => brief.id === verdict.openId) ?? null;
    const waits = verdict.lane === "wait";
    if (verdict.settles && !asks) {
      if (about) this._finish(about.id, verdict.gist ? `Sorted: ${verdict.gist}` : "Sorted");
      this._settlePlate(verdict, item);
    }
    // Skipped, or a quieter word on something that's already on the list.
    if (verdict.lane === "skip" || (waits && about && about.lane !== "wait")) {
      this.briefs.markSeen(item.key, item.source, item.at);
      return null;
    }
    const { id, created } = this.briefs.create({
      ...plainBrief(item, verdict),
      key: item.key,
      source: item.source,
      status: "open",
      lane: verdict.lane,
      // The same thing asked again never ranks lower than it did.
      score: Math.min(0.99, Math.max(verdict.score, about?.score ?? 0)),
      reasons: verdict.reasons,
      who: item.who,
      place: item.place,
      link: item.link,
      ref: item.ref,
      eventAt: item.at,
      expiresAt: waits ? this._waitUntil() : null,
    });
    if (!created) return null;
    // One card per thing: a newer message about the same thing replaces its card. A
    // second question in the same chat gets its own. (Unread, a thread is one thing.)
    const replaced = verdict.read ? (about ? [about] : []) : item.kind === "dm" ? [] : older;
    for (const brief of replaced) {
      if (this.briefs.get(brief.id)?.status === "done") continue;
      this.briefs.update(brief.id, { status: "dismissed", outcome: "Replaced by a newer message" });
      this.items.delete(brief.id);
    }
    if (!waits) this.items.set(id, item);
    return this.briefs.get(id);
  }

  /** The message gave the user what they were waiting for. */
  _settlePlate(verdict, item) {
    const matter = verdict.matterId ? this.memory?.matters.get(verdict.matterId) : null;
    if (!matter || matter.status !== "open" || matter.kind !== "waiting") return;
    // Only the person it was waited on, or the same conversation, can settle it.
    if (matter.whoId !== item.whoId && matter.ref?.group !== item.ref?.group) return;
    if (this.memory.matters.finish(matter.id, `${item.who ?? "They"} answered`)) this._syncPlate();
  }

  // Preparing --------------------------------------------------------------------

  _canPrepare() {
    const hourAgo = this.now() - HOUR;
    this.prepared = this.prepared.filter((at) => at > hourAgo);
    return this.prepared.length < PREPARE_PER_HOUR;
  }

  /** Looks into what's on the short list, a few at a time. Nothing else costs a closer look. */
  _prepareTop(model, { only = null } = {}) {
    if (!model) return Promise.resolve();
    this.preparing ??= (async () => {
      const waiting = this.shelves().top.filter(
        (brief) => MESSAGES.has(brief.source) && brief.status === "open" && !brief.preparedAt && (!only || brief.lane === only)
      );
      for (const brief of waiting.slice(0, PREPARE_PER_CHECK)) {
        if (!this._canPrepare()) break;
        await this._prepareInto(model, brief);
      }
    })().finally(() => {
      this.preparing = null;
    });
    return this.preparing;
  }

  /** Something moved up the list: look into it now rather than at the next check. */
  async _prepareSoon() {
    try {
      if (this.getSettings().awake && !this.running) await this._prepareTop(await this.getModel());
    } catch {
      // No key, or no network: the next check tries again.
    }
  }

  async _prepare(model, item) {
    this.prepared.push(this.now());
    try {
      const subject = item.source === "calendar" ? `${item.event.title} ${item.event.guestNames.join(" ")}` : `${item.who ?? ""}: ${item.text || item.gist || ""}`;
      return await prepareBrief({
        model,
        item,
        readTools: this.toolbox.readTools(),
        manager: this.manager,
        about: this.profile?.summary() ?? "",
        knows: (await this.memory?.workFor(subject)) ?? "",
        now: this.now(),
        timeZone: this.timeZone(),
        onToolResult: this.onToolResult,
        abortSignal: AbortSignal.timeout(PREPARE_TIMEOUT_MS),
        log: this.log,
      });
    } catch (error) {
      this.log("Awake: preparing failed", { source: item.source, error: errorText(error) });
      return null;
    }
  }

  async _prepareInto(model, { id }) {
    const before = this.briefs.get(id);
    if (!before || before.status !== "open") return;
    this.briefs.update(id, { status: "preparing" });
    this._changed();
    const content = await this._prepare(model, this.items.get(id) ?? itemFromBrief(before));
    const brief = this.briefs.get(id);
    this.items.delete(id);
    // Dealt with in the meantime: leave it be.
    if (!brief || brief.status !== "preparing") return;
    const preparedAt = this.now();
    if (!content) {
      this.briefs.update(id, { status: "open", preparedAt });
    } else if (!content.needed) {
      // The whole thread told a different story than the one message did.
      this.briefs.update(id, { ...content, status: "open", preparedAt, urgency: "fyi", lane: "wait", reasons: ["Nothing left for you after reading it all"], expiresAt: this._waitUntil() });
    } else {
      const urgency = calmer(brief.urgency, content.urgency);
      this.briefs.update(id, { ...content, status: "open", preparedAt, urgency, lane: brief.lane === "now" && urgency !== "now" ? "needs" : brief.lane });
    }
    this._changed();
  }

  // Follow-ups and the plate -----------------------------------------------------

  async _followups() {
    const fresh = [];
    const me = this.profile?.get()?.you?.slackUserId || this.slackMe;
    for (const followup of this.briefs.dueFollowups()) {
      if (followup.kind === "remind") {
        this.briefs.finishFollowup(followup.id);
        const existing = followup.briefId ? this.briefs.get(followup.briefId) : null;
        if (existing && existing.status !== "done" && existing.status !== "dismissed") {
          this.briefs.update(existing.id, { status: "open", snoozeUntil: null, lane: "needs", score: 1 });
          fresh.push({ id: existing.id, reminder: true });
          continue;
        }
        const { id } = this.briefs.create({
          key: `remind:${followup.id}`,
          source: "reminder",
          status: "open",
          lane: "needs",
          urgency: "today",
          title: followup.what,
          why: "You asked to be reminded.",
          ref: followup.ref,
          eventAt: followup.dueAt,
        });
        fresh.push({ id, reminder: true });
        continue;
      }
      // reply_check
      const ref = followup.ref ?? {};
      const check = me ? await checkSlackReply({ ref, toolbox: this.toolbox, me }).catch(() => null) : null;
      if (!check) {
        this.briefs.postponeFollowup(followup.id, this.now() + FOLLOWUP_RETRY_MS);
        continue;
      }
      this.briefs.finishFollowup(followup.id);
      if (check.replied) continue;
      const { id } = this.briefs.create({
        ...this._nudge({ who: ref.who, about: ref.title, ref: { ...ref, ts: ref.threadTs ?? ref.afterTs } }),
        key: `nudge:${followup.id}`,
        source: "followup",
      });
      fresh.push({ id });
    }
    return fresh;
  }

  /** A card for something the user is waiting on, with a nudge ready to send. */
  _nudge({ who, about, ref, expectReply = true }) {
    const first = String(who ?? "").split(" ")[0];
    return {
      status: "open",
      lane: "needs",
      urgency: "today",
      title: `No answer from ${who ?? "them"} yet`,
      summary: about ? `You asked about "${about}" and nobody has answered since.` : "Nobody has answered since you asked.",
      why: "You're waiting on this.",
      who: who ?? null,
      place: ref.isDm ? "DM" : "Slack thread",
      link: ref.permalink ?? null,
      ref: { ...ref, group: null },
      proposal: { kind: "reply", label: "Nudge", text: `${first ? `Hi ${first}, ` : ""}any update on this?`, settles: true, expectReply },
      eventAt: this.now(),
    };
  }

  /** Brings up what the user is carrying when it's due, or has been quiet too long. */
  async _raisePlate() {
    const matters = this.memory?.matters;
    if (!matters) return [];
    const fresh = [];
    const me = this.profile?.get()?.you?.slackUserId || this.slackMe;
    const now = this.now();
    const tz = this.timeZone();
    for (const matter of matters.toRaise().slice(0, 5)) {
      const ref = { ...(matter.ref ?? {}), matterId: matter.id, dueAt: matter.dueAt };
      // With its date in the key, it comes up again after it's moved.
      const key = `plate:${matter.id}:${matter.dueAt ?? "undated"}:${matter.raised + 1}`;
      if (matter.kind === "waiting" && ref.channel) {
        // They may have answered already; then it's between the two of them for now.
        const afterTs = String((matter.raisedAt ?? matter.createdAt) / 1000);
        const check = me ? await checkSlackReply({ ref: { ...ref, threadTs: ref.threadTs ?? (ref.isDm ? null : ref.ts), afterTs }, toolbox: this.toolbox, me }).catch(() => null) : null;
        if (!check) continue;
        matters.markRaised(matter.id);
        if (check.replied) continue;
        fresh.push({ id: this.briefs.create({ ...this._nudge({ who: matter.who, about: matter.what, ref, expectReply: false }), key, source: "plate" }).id });
        continue;
      }
      matters.markRaised(matter.id);
      const overdue = matter.dueAt && matter.dueAt <= now;
      const { id } = this.briefs.create({
        key,
        source: "plate",
        status: "open",
        lane: matter.dueAt ? "now" : "needs",
        urgency: matter.dueAt ? "now" : "today",
        title: matter.what,
        why: matter.kind === "promise" ? `You told ${matter.who ?? "them"} you'd do this.` : matter.kind === "waiting" ? `You're waiting on ${matter.who ?? "this"}.` : "On your plate.",
        reasons: matter.dueAt ? [`${overdue ? "Was due" : "Due"} ${sayTime(matter.dueAt, tz)}`] : [],
        who: matter.who,
        place: matter.kind === "promise" ? "You promised" : matter.kind === "waiting" ? "You're waiting" : "To do",
        link: matter.link,
        ref,
        eventAt: matter.dueAt ?? now,
      });
      fresh.push({ id });
    }
    return fresh;
  }

  /** Something on the plate was closed or changed elsewhere: its cards go with it. */
  plateChanged() {
    this._syncPlate();
    this._changed();
  }

  /** Cards for things no longer on the plate, or moved (in a chat, or on the page), are done too. */
  _syncPlate() {
    if (!this.memory) return;
    for (const brief of this.briefs.active("plate")) {
      const matter = brief.ref?.matterId ? this.memory.matters.get(brief.ref.matterId) : null;
      if (matter?.status !== "open") this._finish(brief.id, matter?.outcome ?? "Off your plate");
      else if ((brief.ref.dueAt ?? null) !== matter.dueAt) this._finish(brief.id, matter.dueAt ? `Moved to ${sayTime(matter.dueAt, this.timeZone())}` : "No date any more");
    }
  }

  /**
   * A reminder from the user (a brief's Remind me, or remind_me in chat).
   * @returns {{ ok: boolean, id?: number, error?: string }}
   */
  remind({ what, at, briefId = null }) {
    if (!Number.isFinite(at) || at <= this.now()) return { ok: false, error: "Pick a time in the future." };
    if (briefId) {
      const brief = this.briefs.get(briefId);
      if (!brief) return { ok: false, error: "That brief is gone." };
      this.importance.learn(brief.key, 1, "acted");
      this.briefs.snooze(briefId, at);
      this._changed();
      void this._prepareSoon();
      return { ok: true, id: briefId };
    }
    try {
      const id = this.briefs.addFollowup({ kind: "remind", what, dueAt: at });
      this._changed();
      return { ok: true, id };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  // The morning brief ------------------------------------------------------------

  async _digestIfDue(model, settings) {
    const key = digestDue({ now: this.now(), timeZone: this.timeZone(), at: settings.morningBrief ?? "09:30" });
    if (!key || this.briefs.has(key)) return null;
    const now = this.now();
    const tz = this.timeZone();
    if (settings.watchCalendar !== false && now - this.calendar.fetchedAt > CALENDAR_EVERY_MS) await this._calendar(now);
    const today = localParts(now, tz).date;
    const meetings = this.calendar.events
      .map((event) => describeEvent(event, tz))
      .filter((m) => localParts(m.start, tz).date === today && m.response !== "declined");
    const restricted = this.calendar.restricted.filter((slot) => localParts(slot.start, tz).date === today);
    const { top, next, waiting } = this.shelves();
    const endOfDay = startOfLocalDay(now, tz) + 24 * HOUR;
    const followups = this.briefs.pendingFollowups().filter((f) => f.dueAt < endOfDay);
    const plate = (this.memory?.matters.open() ?? []).filter((m) => (m.dueAt && m.dueAt < endOfDay) || (m.kind === "waiting" && !m.dueAt)).slice(0, 8);
    const facts = digestFacts({ meetings, restricted, open: top, followups, plate, more: { next: next.length, waiting: waiting.length }, now, timeZone: tz });
    let text;
    try {
      text = await composeDigest({ model, facts, about: this.profile?.summary() ?? "", abortSignal: AbortSignal.timeout(PREPARE_TIMEOUT_MS) });
    } catch (error) {
      this.log("Awake: morning brief failed", { error: errorText(error) });
      text = facts;
    }
    const { id } = this.briefs.create({
      key,
      source: "digest",
      status: "open",
      urgency: "today",
      title: "Your morning brief",
      summary: text,
      why: `${meetings.length} meeting${meetings.length === 1 ? "" : "s"}, ${top.length} thing${top.length === 1 ? "" : "s"} for you`,
      eventAt: now,
    });
    return this.briefs.get(id);
  }

  // Telling the user ------------------------------------------------------------

  /** How many more times today it may interrupt. */
  _interruptions(settings) {
    const date = localParts(this.now(), this.timeZone()).date;
    const saved = this.briefs.getState("interruptions");
    const used = saved?.date === date ? saved.count : 0;
    return {
      left: Math.max(0, (settings.interruptsPerDay ?? 3) - used),
      spend: () => this.briefs.setState("interruptions", { date, count: used + 1 }),
    };
  }

  /**
   * Interrupts for reminders the user set, the morning brief, and what can't wait, the
   * last up to a daily limit. Everything else is on the page when they look.
   */
  _alert(fresh, settings) {
    this._changed();
    if (!fresh.length || settings.notify === false || this.alertsPausedUntil > this.now()) return;
    const open = fresh.map((entry) => ({ ...this.briefs.get(entry.id), reminder: entry.reminder })).filter((b) => b.status === "open" || b.status === "preparing");
    const asked = open.filter((b) => b.reminder || b.source === "digest");
    const budget = this._interruptions(settings);
    const pressing = budget.left ? open.filter((b) => b.lane === "now" && !asked.includes(b)) : [];
    if (pressing.length) budget.spend();
    const worth = [...asked, ...pressing];
    if (!worth.length) return;
    if (worth.length === 1) {
      const [b] = worth;
      this.notify({
        title: `${b.reminder ? "Reminder: " : ""}${b.title}`.slice(0, 120),
        body: (b.source === "digest" ? b.why : b.why || b.reasons?.join(" · ") || b.summary || `${b.who ?? ""} ${b.place ?? ""}`).slice(0, 200),
        briefId: b.id,
      });
      return;
    }
    this.notify({
      title: `${worth.length} things need you`,
      body: worth
        .slice(0, 3)
        .map((b) => b.title)
        .join(" · ")
        .slice(0, 200),
    });
  }

  // What the windows ask for ------------------------------------------------------

  /** Everything on the For you page. */
  list() {
    this._syncPlate();
    return { ...this.shelves(), plate: this.memory?.matters.list() ?? [] };
  }

  async go(id, text) {
    const brief = this.briefs.get(id);
    if (!brief) return { ok: false, error: "That brief is gone." };
    try {
      const result = await goBrief({ brief, text, toolbox: this.toolbox, store: this.briefs, copy: this.copy, open: this.open, now: this.now });
      this.log("Awake: go", { source: brief.source, kind: brief.proposal?.kind ?? null, ok: result.ok, mode: result.mode ?? null });
      if (result.ok) this.importance.learn(brief.key, 1, "acted");
      return result;
    } catch (error) {
      this.log("Awake: go failed", { error: errorText(error) });
      return { ok: false, error: "That didn't work. Try again, or open it yourself." };
    } finally {
      this._changed();
      void this._prepareSoon();
    }
  }

  snooze(id, until) {
    return this.remind({ what: "", at: until, briefId: id });
  }

  _finish(id, outcome) {
    this.items.delete(id);
    this.briefs.cancelFollowupsFor(id);
    return this.briefs.finish(id, outcome);
  }

  done(id) {
    const brief = this.briefs.get(id);
    if (!brief) return false;
    this.importance.learn(brief.key, 1, "acted");
    const ok = this._finish(id, "Marked done");
    if (brief.source === "plate" && brief.ref?.matterId) this.memory?.matters.finish(brief.ref.matterId);
    this._changed();
    void this._prepareSoon();
    return ok;
  }

  /** The user opened it, or asked about it: it mattered. */
  touched(id) {
    const brief = this.briefs.get(id);
    if (brief) this.importance.learn(brief.key, 1, "acted");
  }

  /**
   * "Not important": the strongest thing the user can say about a ranking.
   * @returns {{ ok: boolean, effect: "learned" | "plate" | "away",
   *   offer: { kind: "person" | "place", value: string, name: string }[] }}
   *   effect: what it did: moved the ranking, took it off the plate, or only put it away.
   *   offer: what they could see less of from now on
   */
  dismiss(id) {
    const brief = this.briefs.get(id);
    if (!brief) return { ok: false, effect: "away", offer: [] };
    this._remember(brief);
    const learned = this.importance.learn(brief.key, 0, "told");
    this.items.delete(id);
    this.briefs.cancelFollowupsFor(id);
    const ok = this.briefs.dismiss(id);
    const dropped = brief.source === "plate" && brief.ref?.matterId ? this.memory?.matters.drop(brief.ref.matterId) : false;
    this._changed();
    void this._prepareSoon();
    return { ok, effect: dropped ? "plate" : learned ? "learned" : "away", offer: this._about(brief) };
  }

  /** How things stood before the user's last word on a ranking, for Undo. */
  _remember(brief) {
    this.lastWord = { brief, item: this.items.get(brief.id) ?? null, learned: this.importance.before(brief.key) };
  }

  /** Takes back the last "Not important" or "This matters": the card, its place and what was learned. */
  undoFeedback(id) {
    if (this.lastWord?.brief.id !== id) return false;
    const { brief, item, learned } = this.lastWord;
    this.lastWord = null;
    const { status, outcome, lane, score, reasons, expiresAt } = brief;
    // Being looked into when it was put away: its turn comes again.
    this.briefs.update(id, { status: status === "preparing" ? "open" : status, outcome, lane, score, reasons, expiresAt });
    if (item) this.items.set(id, item);
    if (brief.source === "plate" && brief.ref?.matterId && status === "open") this.memory?.matters.reopen(brief.ref.matterId);
    this.importance.takeBack(learned);
    this._changed();
    void this._prepareSoon();
    return true;
  }

  /** The person and channel behind a message, as rules could name them. */
  _about(brief) {
    if (!MESSAGES.has(brief.source)) return [];
    const ref = brief.ref ?? {};
    const person = brief.source === "gmail" ? ref.from : ref.whoId;
    return [
      person && brief.who ? { kind: "person", value: person, name: brief.who } : null,
      brief.source === "slack" && !ref.isDm && ref.channel && brief.place ? { kind: "place", value: ref.channel, name: brief.place } : null,
    ].filter(Boolean);
  }

  /** "This matters": something it held back, or that was put away, and shouldn't have been. */
  promote(id) {
    const brief = this.briefs.get(id);
    if (!brief || !brief.title || !["open", "dismissed", "done"].includes(brief.status)) return { ok: false, effect: "away", offer: [] };
    this._remember(brief);
    const learned = this.importance.learn(brief.key, 1, "told");
    if (brief.source === "plate" && brief.ref?.matterId) this.memory?.matters.reopen(brief.ref.matterId);
    // Ahead of anything it ranked by itself: the user just said so.
    this.briefs.update(id, {
      status: "open",
      outcome: null,
      lane: "needs",
      score: 0.99,
      reasons: ["You said this matters"],
      expiresAt: brief.key.startsWith("cal:") ? brief.expiresAt : null,
    });
    this._changed();
    void this._prepareSoon();
    return { ok: true, effect: learned ? "learned" : "away", offer: this._about(brief) };
  }

  /** "Always show" or "less from" a person or channel. Applies to what's open now, too. */
  setRule(rule) {
    if (!this.importance.store.setRule(rule)) return false;
    for (const brief of this.briefs.open()) {
      if (!this._about(brief).some((entry) => entry.kind === rule.kind && entry.value === rule.value)) continue;
      if (rule.effect === "hide" && brief.lane !== "wait") {
        this.briefs.update(brief.id, { lane: "wait", reasons: [`You asked for less from ${rule.name}`], expiresAt: this._waitUntil() });
      } else if (rule.effect === "show" && brief.lane === "wait" && this.importance.asked(brief.key)) {
        this.briefs.update(brief.id, { lane: "needs", reasons: [`You asked to always see ${rule.name}`], expiresAt: null });
      }
    }
    this._changed();
    void this._prepareSoon();
    return true;
  }

  removeRule(id) {
    const ok = this.importance.store.removeRule(id);
    this._changed();
    return ok;
  }

  /** What it has learned about what matters, for the Memory page. */
  learned() {
    return { ...this.importance.overview(), history: this.briefs.getState("importance:history"), learning: Boolean(this.learning) };
  }

  /** Forgets what it learned, and learns again from the last month. The user's rules stay. */
  relearn() {
    if (this.learning) return false;
    this.importance.store.clear();
    this.briefs.setState("importance:history", null);
    void this._learnFromPast({ again: true });
    this._changed();
    return true;
  }

  /** Whether Go on a Slack reply will post it, or copy it for the user to paste. */
  slackCanSend() {
    return slackCanSend(this.toolbox, "slack");
  }

  /** The list in order, for whats_open in chat. */
  openForChat() {
    const { top, next } = this.shelves();
    return [...top, ...next].map((b) => ({
      id: b.id,
      title: b.title,
      why: b.why || b.reasons.join(", "),
      urgency: b.urgency,
      who: b.who,
      where: b.place,
      link: b.link,
      proposal: b.proposal ? { kind: b.proposal.kind, label: b.proposal.label } : null,
    }));
  }
}

module.exports = { Awake, SOURCE_NAMES, TICK_MS };
