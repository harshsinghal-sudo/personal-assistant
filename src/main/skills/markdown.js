// The small header at the top of a skill or note file: "key: value" lines between two
// "---" lines, with one level of indented "name: text" lines under a key (a skill's
// inputs). It's the part of YAML these files use, and nothing more.

const HEADER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/;

function unquote(value) {
  const text = value.trim();
  if (text.length > 1 && text.startsWith('"') && text.endsWith('"')) {
    try {
      return String(JSON.parse(text));
    } catch {
      return text.slice(1, -1);
    }
  }
  return text.length > 1 && text.startsWith("'") && text.endsWith("'") ? text.slice(1, -1) : text;
}

/** A model sometimes wraps a whole file in a code fence. */
function unfence(text) {
  const trimmed = String(text ?? "").trim();
  const fenced = trimmed.match(/^```[a-z]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/i);
  return (fenced ? fenced[1] : trimmed).trim();
}

/**
 * Models often forget the line that ends the header and go on after a blank one. When what
 * comes before that blank line is a header (it has the key ours start with), it's ended there.
 */
function closeHeader(text, firstKey) {
  if (HEADER.test(text) && splitHeader(text).head[firstKey]) return text;
  const open = text.match(/^(---[ \t]*\r?\n(?:[ \t]*[A-Za-z][\w-]*:.*\r?\n)+)[ \t]*\r?\n/);
  return open && new RegExp(`^---[ \\t]*\\r?\\n${firstKey}:`).test(open[1]) ? `${open[1]}---\n\n${text.slice(open[0].length)}` : text;
}

/** A skill file a model wrote, without the words or code fence it put around it. */
function findFile(text) {
  const whole = String(text ?? "");
  const start = whole.search(/^[ \t]*---[ \t]*\r?\n(?=[ \t]*name:)/m);
  if (start === -1) return unfence(whole);
  const fenced = /```[a-z]*[ \t]*\r?\n\s*$/i.test(whole.slice(0, start));
  const file = whole.slice(start).trim();
  return closeHeader((fenced ? file.replace(/\r?\n```(?![\s\S]*\n```)[\s\S]*$/, "") : file).trim(), "name");
}

/** @returns {{ head: Record<string, string | Record<string, string>>, body: string } | null} null without a header */
function splitHeader(text) {
  const match = String(text ?? "").match(HEADER);
  if (!match) return null;
  const head = {};
  let under = null;
  for (const line of match[1].split(/\r?\n/)) {
    const pair = line.match(/^(\s*)([A-Za-z][\w-]*):(?:\s+(.*)|\s*)$/);
    if (!pair) continue;
    const [, indent, key, value = ""] = pair;
    if (indent && under) {
      if (typeof head[under] !== "object") head[under] = {};
      head[under][key] = unquote(value);
    } else if (!indent) {
      head[key] = unquote(value);
      under = value.trim() ? null : key;
    }
  }
  return { head, body: match[2].trim() };
}

module.exports = { closeHeader, findFile, splitHeader, unfence };
