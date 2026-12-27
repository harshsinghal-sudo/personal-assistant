// About me (PRD v5.0, Context → Profile): what the user tells the assistant about
// themselves. Only the user changes it, in Settings → About me. It goes into every
// request's system prompt as a short summary.

const LIMITS = {
  text: 120,
  description: 200,
  notes: 500,
  sample: 300,
  areas: 10,
  terms: 15,
  term: 40,
  people: 20,
  channels: 20,
  samples: 3,
};

/** Roughly 800 tokens: the summary is cut here so a long profile can't crowd the prompt. */
const SUMMARY_MAX_CHARS = 3_200;

const SLACK_USER_ID = /^[UW][A-Z0-9]{6,}$/;

function emptyProfile() {
  return {
    you: { name: "", slackUserId: "", title: "", timeZone: "" },
    workAreas: [],
    keyPeople: [],
    priorityChannels: [],
    mutedChannels: [],
    writing: { signOff: "", tone: "", samples: [] },
    notes: "",
  };
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** One line of text: trimmed, single-spaced, cut to max. */
function line(value, max = LIMITS.text) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

/** Free text that may keep its line breaks. */
function block(value, max) {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").trim().slice(0, max);
}

function list(value, max, clean) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of value) {
    const cleaned = clean(entry);
    if (!cleaned) continue;
    const key = JSON.stringify(cleaned).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= max) break;
  }
  return out;
}

/** "kyc-ops", "#KYC-Ops " → "#kyc-ops" */
function channelName(value) {
  const name = line(value, 80).replace(/^#+/, "").toLowerCase();
  return /^[a-z0-9][a-z0-9._-]*$/.test(name) ? `#${name}` : "";
}

/**
 * Checks and cleans a profile from a window. Unknown keys are dropped, text is cut
 * to its limit, and lists are capped and de-duplicated.
 */
function cleanProfile(input) {
  if (!isObject(input)) throw new Error("The profile must be an object");
  const you = isObject(input.you) ? input.you : {};
  const writing = isObject(input.writing) ? input.writing : {};
  const slackUserId = line(you.slackUserId, 20).toUpperCase();
  return {
    you: {
      name: line(you.name),
      slackUserId: SLACK_USER_ID.test(slackUserId) ? slackUserId : "",
      title: line(you.title),
      timeZone: line(you.timeZone, 60),
    },
    workAreas: list(input.workAreas, LIMITS.areas, (area) => {
      if (!isObject(area)) return null;
      const name = line(area.name, 60);
      if (!name) return null;
      return {
        name,
        description: line(area.description, LIMITS.description),
        terms: list(area.terms, LIMITS.terms, (term) => line(term, LIMITS.term) || null),
      };
    }),
    keyPeople: list(input.keyPeople, LIMITS.people, (person) => {
      if (!isObject(person)) return null;
      const name = line(person.name, 80);
      if (!name) return null;
      const slackId = line(person.slackId, 20).toUpperCase();
      return {
        name,
        note: line(person.note, 80),
        ...(SLACK_USER_ID.test(slackId) ? { slackId } : {}),
      };
    }),
    priorityChannels: list(input.priorityChannels, LIMITS.channels, (c) => channelName(c) || null),
    mutedChannels: list(input.mutedChannels, LIMITS.channels, (c) => channelName(c) || null),
    writing: {
      signOff: line(writing.signOff, 60),
      tone: line(writing.tone, LIMITS.description),
      samples: list(writing.samples, LIMITS.samples, (s) => block(s, LIMITS.sample) || null),
    },
    notes: block(input.notes, LIMITS.notes),
  };
}

function isEmpty(profile) {
  const p = profile ?? emptyProfile();
  return (
    !p.you.name &&
    !p.you.slackUserId &&
    !p.you.title &&
    p.workAreas.length === 0 &&
    p.keyPeople.length === 0 &&
    p.priorityChannels.length === 0 &&
    p.mutedChannels.length === 0 &&
    !p.writing.signOff &&
    !p.writing.tone &&
    p.writing.samples.length === 0 &&
    !p.notes
  );
}

/** The profile as the model reads it, or "" when there's nothing in it. */
function summarizeProfile(profile) {
  if (!profile || isEmpty(profile)) return "";
  const lines = [];
  const { you } = profile;
  const who = [
    you.name || "The user",
    you.slackUserId && `(Slack ${you.slackUserId})`,
  ].filter(Boolean).join(" ");
  const details = [you.title, you.timeZone && `time zone ${you.timeZone}`].filter(Boolean).join(", ");
  if (you.name || you.slackUserId || details) lines.push(`${who}${details ? `, ${details}` : ""}.`);
  if (profile.workAreas.length) {
    lines.push("Work areas:");
    for (const area of profile.workAreas) {
      const description = area.description.replace(/[.\s]+$/, "");
      const terms = area.terms.length ? ` Search terms: ${area.terms.join(", ")}.` : "";
      lines.push(`- ${area.name}${description ? `: ${description}` : ""}.${terms}`);
    }
  }
  if (profile.keyPeople.length) {
    const people = profile.keyPeople.map(
      (p) => `${p.name}${p.note ? ` (${p.note})` : ""}${p.slackId ? ` [${p.slackId}]` : ""}`
    );
    lines.push(`Key people: ${people.join("; ")}.`);
  }
  if (profile.priorityChannels.length) lines.push(`Priority channels: ${profile.priorityChannels.join(", ")}.`);
  if (profile.mutedChannels.length) lines.push(`Muted (leave out unless asked): ${profile.mutedChannels.join(", ")}.`);
  const { writing } = profile;
  if (writing.signOff || writing.tone) {
    lines.push(
      `How they write: ${[writing.tone, writing.signOff && `sign-off "${writing.signOff}"`].filter(Boolean).join("; ")}.`
    );
  }
  if (writing.samples.length) {
    lines.push("Messages they wrote (for tone only):");
    for (const sample of writing.samples) lines.push(`> ${sample.replace(/\n/g, "\n> ")}`);
  }
  if (profile.notes) lines.push(`Their own notes: ${profile.notes}`);
  const text = lines.join("\n");
  return text.length > SUMMARY_MAX_CHARS ? `${text.slice(0, SUMMARY_MAX_CHARS - 1)}…` : text;
}

/**
 * The "You" part of the profile from Slack's slack_read_user_profile (detailed) result.
 * Only name, user id, title and time zone are read; email and phone are left alone.
 * @param {string} text
 */
function profileFromSlack(text) {
  const { unwrap } = require("./directory");
  const body = unwrap(text);
  const field = (label) => {
    const value = body.match(new RegExp(`^${label}: *(.*)$`, "m"))?.[1] ?? "";
    return line(value);
  };
  const slackUserId = field("User ID").toUpperCase();
  return {
    name: field("Real Name") || field("Display Name") || field("Name"),
    slackUserId: SLACK_USER_ID.test(slackUserId) ? slackUserId : "",
    title: field("Title"),
    timeZone: line(field("Timezone"), 60),
  };
}

class ProfileStore {
  /** @param {import("node:sqlite").DatabaseSync} db @param {{ now?: () => number }} [options] */
  constructor(db, { now = Date.now } = {}) {
    this.db = db;
    this.now = now;
  }

  get() {
    const row = this.db.prepare("SELECT data FROM profile WHERE id = 1").get();
    if (!row) return emptyProfile();
    try {
      return cleanProfile(JSON.parse(row.data));
    } catch {
      return emptyProfile();
    }
  }

  /** Saves a whole profile after cleaning it; returns what was saved. */
  save(input) {
    const profile = cleanProfile(input);
    this.db
      .prepare(
        `INSERT INTO profile (id, data, updated_at) VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
      )
      .run(JSON.stringify(profile), this.now());
    return profile;
  }

  summary() {
    return summarizeProfile(this.get());
  }
}

module.exports = { ProfileStore, cleanProfile, emptyProfile, isEmpty, summarizeProfile, profileFromSlack, LIMITS };
