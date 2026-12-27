// How the pages say when: "5 min ago", "tomorrow 9:30 AM", "Dec 24".

const DAY_MS = 86_400_000;

export function ago(timestamp: number | null, now: number): string {
  if (!timestamp) return "";
  const minutes = Math.round((now - timestamp) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return day(timestamp);
}

export function day(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString([], { month: "short", day: "numeric" });
}

export function clock(timestamp: number): string {
  const date = new Date(timestamp);
  const today = new Date();
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === today.toDateString()) return time;
  if (date.toDateString() === new Date(today.getTime() + DAY_MS).toDateString()) return `tomorrow ${time}`;
  if (date.toDateString() === new Date(today.getTime() - DAY_MS).toDateString()) return `yesterday ${time}`;
  return `${date.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })} ${time}`;
}

/** A local time some days from today. */
export function at(daysAhead: number, hours: number, minutes = 0): number {
  const date = new Date();
  date.setDate(date.getDate() + daysAhead);
  date.setHours(hours, minutes, 0, 0);
  return date.getTime();
}

/** Days until the next given weekday (0 = Sunday), at least one. */
export function daysUntil(weekday: number): number {
  return ((weekday - new Date().getDay() + 6) % 7) + 1;
}
