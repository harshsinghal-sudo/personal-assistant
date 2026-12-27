// Dates the way the user counts them: local days, work days and clock times.

const DAY = 24 * 60 * 60 * 1000;
const WEEKEND = new Set(["Sat", "Sun"]);

/** The local date and time parts in a time zone. */
function localParts(ms, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(ms)
      .map((part) => [part.type, part.value])
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

/** The start of the local day containing ms, as a timestamp. */
function startOfLocalDay(ms, timeZone) {
  const { minutes } = localParts(ms, timeZone);
  const seconds = new Date(ms).getUTCSeconds();
  return ms - minutes * 60_000 - seconds * 1000 - (ms % 1000);
}

/** "09:30" → 570; anything else → null (off). */
function parseTime(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value ?? ""));
  if (!match) return null;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  return minutes < 24 * 60 ? minutes : null;
}

const isWorkday = (ms, timeZone) => !WEEKEND.has(localParts(ms, timeZone).weekday);

/** The same time of day this many work days later: Friday evening + 1 is Monday evening. */
function addWorkdays(ms, days, timeZone) {
  let at = ms;
  for (let left = days; left > 0; ) {
    at += DAY;
    if (isWorkday(at, timeZone)) left--;
  }
  return at;
}

/** "2026-12-26T18:00" in local time → ms; a bare day means 6 pm, or its end when asked. */
function localTime(value, { endOfDay = false } = {}) {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(String(value ?? "").trim());
  if (!match) return null;
  const [, year, month, day, hour, minute] = match;
  const at =
    hour === undefined
      ? new Date(Number(year), Number(month) - 1, Number(day), endOfDay ? 23 : 18, endOfDay ? 59 : 0)
      : new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute));
  return Number.isFinite(at.getTime()) ? at.getTime() : null;
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const PARTS_OF_DAY = { morning: 10, noon: 12, afternoon: 15, evening: 18, night: 21 };
const MONTH = `(?:${MONTHS.join("|")})[a-z]*`;
const DAY_WORDS = `today|tonight|tomorrow|(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?|\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}|${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?|eow|(?:the\\s+)?end of (?:the\\s+|this\\s+)?week`;
const END_OF_DAY = "eod|cob|(?:the\\s+)?end of (?:the\\s+)?day";
const TIME_WORDS = `(?:at\\s+)?\\d{1,2}(?::\\d{2})?\\s*[ap]m|(?:at\\s+)?\\d{1,2}:\\d{2}|${Object.keys(PARTS_OF_DAY).join("|")}|${END_OF_DAY}`;
const NAMED_DAYS = new RegExp(`\\b(?:${DAY_WORDS})\\b`, "gi");
/** "by Friday", "by 5 pm tomorrow", "before 26 Dec", but not "before Friday's review". */
const DEADLINE = new RegExp(
  `\\b(by|before|until|till|due(?:\\s+(?:by|on))?)\\s+(?:(?:this\\s+)?(?<t1>${TIME_WORDS})(?:,?\\s+(?:on\\s+)?(?<d1>${DAY_WORDS}))?|(?:(?:the\\s+)?end of\\s+|this\\s+)?(?<d2>${DAY_WORDS})(?:,?\\s+(?<t2>${TIME_WORDS}))?)(?![\\w'’-]|\\s+(?:${TIME_WORDS})['’])`,
  "i"
);

/** The local day a word names, or null. Weekdays are the next one after today. */
function dayNamed(word, today) {
  const on = (days) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + days);
  if (!word || word === "today" || word === "tonight") return on(0);
  if (word === "tomorrow") return on(1);
  if (word === "eow" || word.endsWith("week")) return on((5 - today.getDay() + 7) % 7);
  const month = MONTHS.findIndex((name) => new RegExp(`\\b${name}`).test(word));
  if (/\d/.test(word) && month >= 0) {
    const day = Number(word.match(/\d+/)[0]);
    const date = new Date(today.getFullYear(), month, day);
    if (date.getMonth() !== month) return null;
    return date < on(-1) ? new Date(today.getFullYear() + 1, month, day) : date;
  }
  const weekday = WEEKDAYS.indexOf(word.slice(0, 3));
  return weekday < 0 ? null : on(((weekday - today.getDay() + 6) % 7) + 1);
}

/** "5:30 pm" → [17, 30], "evening" → [18, 0], or null. */
function clockNamed(word) {
  if (!word) return null;
  if (word in PARTS_OF_DAY) return [PARTS_OF_DAY[word], 0];
  if (!/\d/.test(word)) return [18, 0]; // the end of the day
  const [, hour, minute = "0", half] = /(\d{1,2})(?::(\d{2}))?\s*([ap]m)?/.exec(word);
  const at = half ? (Number(hour) % 12) + (half === "pm" ? 12 : 0) : Number(hour);
  return at < 24 && Number(minute) < 60 ? [at, Number(minute)] : null;
}

/**
 * A deadline written into a text, in local time: "Send the doc by Friday".
 * @returns {{ at: number, rest: string } | null} rest: the text without it
 */
function deadlineIn(text, now) {
  const found = DEADLINE.exec(text);
  if (!found) return null;
  const word = found[1].toLowerCase();
  const after = text.slice(found.index + found[0].length).replace(/^\s*\([^()]*(?:\d|day)[^()]*\)/i, "");
  // "By Friday at 5": morning or evening is for the model to tell.
  if (/^\s+at\s+\d/i.test(after)) return null;
  const time = (found.groups.t1 ?? found.groups.t2)?.toLowerCase().replace(/^at\s+/, "");
  const named = (found.groups.d1 ?? found.groups.d2 ?? (/^[a-z]*(?:eod|cob|day)$|end of/.test(time ?? "") ? "today" : undefined))?.toLowerCase().replace(/\s+/g, " ");
  const today = new Date(now);
  const day = dayNamed(named, today);
  const clock = time ? clockNamed(time) : [named === "tonight" ? 21 : 18, 0];
  if (!day || !clock) return null;
  // "Before Friday" is over when Friday starts.
  if (word === "before" && !time) day.setDate(day.getDate() - 1);
  day.setHours(clock[0], clock[1]);
  // "By 10 am", said at eleven, is tomorrow. "By today", said at eight, is still today.
  if (day.getTime() <= now && !named) day.setDate(day.getDate() + 1);
  if (day.getTime() <= now) day.setHours(23, 0);
  if (day.getTime() <= now) return null;
  if (word === "until" || word === "till") return { at: day.getTime(), rest: text };
  const rest = `${text.slice(0, found.index)}${after}`.replace(/\s+/g, " ").replace(/[\s,;:–-]+$/, "").trim();
  return { at: day.getTime(), rest: rest.length >= 3 ? rest : text };
}

/** The one day a text names, or null: none, several, or one that's only counted from. */
function dayIn(text, now) {
  const named = text.match(NAMED_DAYS) ?? [];
  if (named.length !== 1 || /\b(?:until|till|after|earlier|later|next day|day before)\b/i.test(text)) return null;
  const deadline = deadlineIn(text, now);
  if (deadline) return deadline.at;
  return /\bbefore\b/i.test(text) ? null : (dayNamed(named[0].toLowerCase().replace(/\s+/g, " "), new Date(now))?.getTime() ?? null);
}

/**
 * Asked for "Tuesday", a model is a day off now and then, or a week late. When the words the
 * time comes from name one day, that day counts, at the model's hour.
 */
function onNamedDay(ms, said, now) {
  const named = dayIn(said, now);
  if (named === null) return ms;
  const off = Math.round((new Date(ms).setHours(12, 0, 0, 0) - new Date(named).setHours(12, 0, 0, 0)) / DAY);
  const weekLate = off === 7 && !/\b(?:next|following|weeks?)\b/i.test(said);
  if (Math.abs(off) !== 1 && !weekLate) return ms;
  const date = new Date(ms);
  date.setDate(date.getDate() - off);
  return date.getTime();
}

/**
 * A due date as a model gives it: "2026-12-26T18:00", or in words after all. Midnight, or
 * the minute before, is how it says "that day": then it's due at 6 pm.
 * @param {string} [said] the words the date comes from (onNamedDay)
 */
function dueTime(value, now, said = "") {
  const given = String(value ?? "").replace(/[T ](?:00:00|23:59)(?::\d{2})?$/, "");
  const due = localTime(given) ?? deadlineIn(`by ${given}`, now)?.at ?? null;
  return due === null ? null : onNamedDay(due, said, now);
}

/** The next days by name and date, for a prompt: "by Friday" then gets the right date. */
function calendarLines(now, timeZone, days = 9) {
  return Array.from({ length: days }, (_, i) => {
    const { date, weekday } = localParts(now + i * DAY, timeZone);
    return `${i === 0 ? "today " : i === 1 ? "tomorrow " : ""}${weekday} ${date}`;
  }).join(", ");
}

/** "Fri 26 Dec, 6:00 pm", in the user's time zone. */
function sayTime(ms, timeZone) {
  return new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true, timeZone }).format(ms);
}

/** "6:00 PM" */
function clock(ms, timeZone) {
  return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone }).format(ms);
}

module.exports = { DAY, addWorkdays, calendarLines, clock, deadlineIn, dueTime, isWorkday, localParts, localTime, onNamedDay, parseTime, sayTime, startOfLocalDay };
