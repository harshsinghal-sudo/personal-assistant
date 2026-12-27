// The assistant's settings, a small JSON file in its data folder. Secrets are not
// kept here (see secrets.js).

const fs = require("node:fs");
const path = require("node:path");

// Until the Step 6 eval passes a cheaper model, the fallback is the default (PRD D3).
const DEFAULT_MODEL = "anthropic/claude-haiku-5.5";

const DEFAULTS = Object.freeze({
  hotkey: "Control+Alt+Space",
  model: DEFAULT_MODEL,
  // OpenRouter routes only to providers that don't store or train on prompts.
  privateProvidersOnly: true,
  launchAtLogin: false,
  // Awake mode (PRD Phase 2): watch Slack, Gmail and Calendar while the Mac is awake.
  awake: true,
  awakeEveryMinutes: 3,
  watchSlack: true,
  watchGmail: true,
  watchCalendar: true,
  /** "HH:MM" on work days, or "off". */
  morningBrief: "09:30",
  notify: true,
  // Go may post Slack replies: asks Slack for chat:write at the next sign-in.
  slackSend: false,
  // Importance (PRD Phase 3): how much of the user's attention it may ask for.
  /** Cards shown at once under "What matters now". */
  attentionMax: 5,
  /** Notifications a day for what can't wait. Reminders the user set don't count. */
  interruptsPerDay: 3,
  // Memory (PRD Phase 3): what it may keep by itself.
  learnFromChats: true,
  trackPromises: true,
});

const MODEL_ID = /^[A-Za-z0-9._\-/:~]{1,120}$/;
const HOTKEY = /^[A-Za-z0-9+]{1,64}$/;

/** Checks one changed setting; returns the cleaned value or throws. */
function validate(key, value) {
  switch (key) {
    case "hotkey":
      if (typeof value === "string" && HOTKEY.test(value)) return value;
      break;
    case "model":
      if (typeof value === "string" && MODEL_ID.test(value.trim())) return value.trim();
      break;
    case "privateProvidersOnly":
    case "launchAtLogin":
    case "awake":
    case "watchSlack":
    case "watchGmail":
    case "watchCalendar":
    case "notify":
    case "slackSend":
    case "learnFromChats":
    case "trackPromises":
      if (typeof value === "boolean") return value;
      break;
    case "attentionMax":
      if (Number.isInteger(value) && value >= 1 && value <= 20) return value;
      break;
    case "interruptsPerDay":
      if (Number.isInteger(value) && value >= 0 && value <= 50) return value;
      break;
    case "awakeEveryMinutes":
      if (Number.isInteger(value) && value >= 2 && value <= 30) return value;
      break;
    case "morningBrief":
      if (value === "off") return value;
      if (typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return value;
      break;
    default:
      throw new Error(`Unknown setting: ${key}`);
  }
  throw new Error(`Invalid value for ${key}`);
}

class SettingsStore {
  constructor(file) {
    this.file = file;
    this.values = { ...DEFAULTS };
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const key of Object.keys(DEFAULTS)) {
        if (!(key in saved)) continue;
        try {
          this.values[key] = validate(key, saved[key]);
        } catch {
          // A bad saved value falls back to the default.
        }
      }
    } catch {
      // First run, or an unreadable file: defaults.
    }
  }

  get() {
    return { ...this.values };
  }

  /** Applies a partial change after checking every key; returns the new settings. */
  update(patch) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error("Settings must be an object");
    }
    const next = { ...this.values };
    for (const [key, value] of Object.entries(patch)) next[key] = validate(key, value);
    this.values = next;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, this.file);
    return this.get();
  }
}

module.exports = { SettingsStore, DEFAULTS, DEFAULT_MODEL };
