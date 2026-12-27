// Keeps passwords, keys and card numbers out of memory, and out of what the app itself
// sends to the model from the user's own messages (people do paste them into chats).

const SECRET_PATTERNS = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/, // API keys (OpenRouter, OpenAI, Stripe…)
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/, // Slack tokens
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, // GitHub tokens
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access keys
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?/, // signed web tokens
  /\b(?:password|passwd|passcode|pwd|otp|pin|cvv)\b\s*(?:is|:|=)\s*\S+/i,
  /\b(?:client[ _-]?secret|secret[ _-]?key|api[ _-]?key|access[ _-]?token|auth[ _-]?token)\b\s*(?:is|:|=)?\s*[^\s,;]{8,}/i,
  /\b\d(?:[ -]?\d){12,18}\b/, // card numbers
  /\b(?=[A-Za-z0-9_+/=-]*\d)(?=[A-Za-z0-9_+/=-]*[A-Za-z])[A-Za-z0-9_+/=-]{32,}\b/, // long random tokens
];
const EVERY_SECRET = SECRET_PATTERNS.map((pattern) => new RegExp(pattern.source, `${pattern.flags}g`));

/** Whether a text holds something that looks like a password, key or card number. */
function looksSecret(text) {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

/** The same text with anything that looks secret blanked out, and links shortened to their site. */
function hideSecrets(text) {
  // Links first: a document's id looks just like a random token.
  let out = String(text ?? "").replace(/https?:\/\/([^\s/)>|]+)[^\s)>]*/g, "(link: $1)");
  for (const pattern of EVERY_SECRET) out = out.replace(pattern, "[hidden]");
  return out;
}

/** Text with anything that looks secret taken out and its links (and what's marked as left out) left alone, for something the user keeps. */
function blankSecrets(text) {
  return String(text ?? "")
    .split(/(https?:\/\/[^\s)>]+|\[left out[^\]]*\])/)
    .map((part, index) => (index % 2 ? part : EVERY_SECRET.reduce((out, pattern) => out.replace(pattern, "[left out]"), part)))
    .join("");
}

module.exports = { blankSecrets, hideSecrets, looksSecret };
