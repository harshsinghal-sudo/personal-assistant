// What's on the For you page, and in what order (PRD Phase 3 → Importance → Attention).
// The score says whether something matters. This says what to look at now: a short list,
// the most pressing first, and the rest behind it. As one is dealt with, the next moves up.

const HOUR = 60 * 60 * 1000;

/** Without a score of their own: things the user asked for, or is carrying. */
const DEFAULT_SCORE = { plate: 0.8, followup: 0.7, calendar: 0.55 };
const PRESSING = { now: 0.4, today: 0.12, later: 0, fyi: -0.2 };

/** Where a brief stands among the others: how much it matters, plus how soon. */
function rankOf(brief, now) {
  const score = brief.score ?? DEFAULT_SCORE[brief.source] ?? 0.5;
  const due = brief.ref?.dueAt ?? (brief.source === "calendar" ? brief.eventAt : null);
  const soon = due ? (due <= now ? 0.25 : due - now <= 2 * HOUR ? 0.2 : due - now <= 8 * HOUR ? 0.08 : 0) : 0;
  return score + (PRESSING[brief.urgency] ?? 0) + (brief.lane === "now" ? 0.3 : 0) + soon;
}

const needsUser = (brief) => brief.lane !== "wait" && brief.source !== "digest";

/**
 * @param {object[]} briefs from BriefStore.list()
 * @param {{ max?: number, now?: number }} [options] max: how many to show at once
 * @returns {{ digest: object | null, top: object[], next: object[], waiting: object[], later: object[], done: object[] }}
 *   top: what matters now. next: matters too, but the list is full. waiting: can wait.
 */
function arrange(briefs, { max = 5, now = Date.now() } = {}) {
  const live = briefs.filter((b) => b.status === "open" || b.status === "preparing");
  const byRank = (a, b) => rankOf(b, now) - rankOf(a, now) || (b.eventAt ?? b.createdAt) - (a.eventAt ?? a.createdAt);
  // The user picked the time for these themselves, so they never wait for a place.
  const reminders = live.filter((b) => needsUser(b) && b.source === "reminder").sort((a, b) => (b.eventAt ?? 0) - (a.eventAt ?? 0));
  const ranked = live.filter((b) => needsUser(b) && b.source !== "reminder").sort(byRank);
  const room = Math.max(0, max - reminders.length);
  return {
    digest: live.filter((b) => b.source === "digest").sort((a, b) => b.createdAt - a.createdAt)[0] ?? null,
    top: [...reminders, ...ranked.slice(0, room)],
    next: ranked.slice(room),
    waiting: live.filter((b) => b.lane === "wait" && b.source !== "digest").sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.createdAt - a.createdAt),
    later: briefs.filter((b) => b.status === "snoozed").sort((a, b) => (a.snoozeUntil ?? 0) - (b.snoozeUntil ?? 0)),
    done: briefs.filter((b) => b.status === "done" || b.status === "dismissed"),
  };
}

module.exports = { arrange, rankOf };
