// The user's notes: one Markdown file each, in the data folder, readable without the app.
// Not to be confused with memory/notes.js, which holds one-line facts about the user.

const fs = require("node:fs");
const path = require("node:path");
const { closeHeader, splitHeader, unfence } = require("./markdown");
const { blankSecrets } = require("../memory/redact");
const { localParts } = require("../days");

const MAX_TITLE = 120;
const MAX_BODY = 200_000;
const FILE = /^[^/\\\0]{1,160}\.md$/;
const COMMON = new Set("the and for with that this from what when where who how are was were did does about our you your have has had note notes".split(" "));

const oneLine = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

function slug(title) {
  return oneLine(title).toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "note";
}

const words = (text) => [...new Set(String(text ?? "").toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter((word) => word.length > 1 && !COMMON.has(word)))];

class Notebook {
  /** @param {{ dir: string, now?: () => number, timeZone?: () => string | undefined }} options */
  constructor({ dir, now = Date.now, timeZone = () => undefined }) {
    Object.assign(this, { dir, now, timeZone });
  }

  /**
   * Saves one note. `text` may be a whole note file, as make-note writes it, or only the note.
   * The date is always today's, whatever the text says.
   * @returns {{ id: string, title: string, created: string, tags: string[], body: string, hidden: boolean }}
   *   hidden: something that looked like a password or key was left out
   */
  add({ text, title = "" }) {
    const clean = closeHeader(unfence(text), "title");
    const parts = splitHeader(clean);
    // Pasted text can start with a header of its own; only one with a title is ours.
    const ours = parts && typeof parts.head.title === "string" && parts.head.title ? parts : null;
    const written = (ours ? ours.body : clean).slice(0, MAX_BODY);
    const body = blankSecrets(written);
    if (!body.trim()) throw new Error("There was nothing to save.");
    const firstLine = body.split("\n").find((line) => line.trim()) ?? "";
    const name = blankSecrets(oneLine(ours?.head.title || title || firstLine.replace(/^[#*\s-]+/, "")).slice(0, MAX_TITLE));
    const tags = oneLine(ours?.head.tags).replace(/^\[|\]$/g, "").split(",").map((tag) => oneLine(tag).replace(/^["']|["']$/g, "").toLowerCase()).filter(Boolean).slice(0, 5);
    const created = localParts(this.now(), this.timeZone()).date;
    const file = `---\ntitle: ${JSON.stringify(name)}\ncreated: ${created}\ntags: [${tags.join(", ")}]\n---\n\n${body.trim()}\n`;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (let n = 1; ; n++) {
      const id = `${created} ${slug(name)}${n > 1 ? `-${n}` : ""}.md`;
      try {
        // "wx" never writes over a note that's already there.
        fs.writeFileSync(path.join(this.dir, id), file, { mode: 0o600, flag: "wx" });
      } catch (error) {
        if (error.code === "EEXIST" && n < 1000) continue;
        throw error;
      }
      return { id, title: name, created, tags, body: body.trim(), hidden: body !== written };
    }
  }

  /** The note's file, or null when it isn't one of ours. */
  file(id) {
    if (typeof id !== "string" || !FILE.test(id) || id.startsWith(".")) return null;
    const file = path.join(this.dir, id);
    return fs.existsSync(file) ? file : null;
  }

  get(id) {
    const file = this.file(id);
    if (!file) return null;
    const text = fs.readFileSync(file, "utf8");
    const { head, body } = splitHeader(text) ?? { head: {}, body: text.trim() };
    return {
      id,
      title: oneLine(head.title) || id.slice(0, -3),
      created: oneLine(head.created),
      tags: oneLine(head.tags).replace(/^\[|\]$/g, "").split(",").map(oneLine).filter(Boolean),
      body,
      at: fs.statSync(file).mtimeMs,
    };
  }

  /** Every note, newest first. */
  list() {
    let files = [];
    try {
      files = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    return files.map((id) => this.get(id)).filter(Boolean).sort((a, b) => b.created.localeCompare(a.created) || b.at - a.at);
  }

  /** The notes that share most words with a question; the title and tags count more. */
  search(about, limit = 3) {
    const wanted = words(about);
    if (!wanted.length) return [];
    return this.list()
      .map((note) => {
        const top = words(`${note.title} ${note.tags.join(" ")} ${note.created}`);
        const body = new Set(words(note.body));
        const score = wanted.reduce((sum, word) => sum + (top.includes(word) ? 3 : 0) + (body.has(word) ? 1 : 0), 0);
        return { note, score };
      })
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ note }) => note);
  }
}

module.exports = { Notebook };
