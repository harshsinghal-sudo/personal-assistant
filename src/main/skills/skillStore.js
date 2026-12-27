// Skills and the planner prompt, as Markdown files. The ones that come with the app are in
// skills/ and prompts/; the user's own, and their changed copies of ours, are in the data
// folder and win over a built-in of the same name. So an app update never overwrites the
// user's words, and "Restore original" only has to remove their copy.

const fs = require("node:fs");
const path = require("node:path");
const { splitHeader, unfence } = require("./markdown");

const ROOT = path.join(__dirname, "..", "..", "..");
const PLANNER_FILE = "extract-actions.md";
const SKILL_NAME = /^[a-z][a-z0-9-]{1,40}$/;
const MAX_FILE_CHARS = 20_000;
/**
 * All a skill can do with its result. Code decides what each one means (runner.js):
 *   none : it's text, shown or passed on
 *   note : it's saved as a note, with Undo
 *   skill: it's saved as a skill, once the user approves it. Only save-skill has this.
 */
const EFFECTS = new Set(["none", "note", "skill"]);
const SKILL_WRITER = "save-skill";
const PLANNER_SLOTS = ["{{SKILLS}}", "{{NOW}}"];

/**
 * Reads a skill file. Throws, in words for the user, when it can't be used.
 * @returns {{ name: string, description: string, inputs: Record<string, string>, effect: string, body: string, text: string }}
 */
function parseSkill(raw) {
  const text = unfence(raw);
  if (text.length > MAX_FILE_CHARS) throw new Error("That skill is too long.");
  const parts = splitHeader(text);
  if (!parts) throw new Error("A skill starts with a header between two --- lines.");
  const { name, description, inputs, effect = "none" } = parts.head;
  if (typeof name !== "string" || !SKILL_NAME.test(name)) throw new Error("Give it a name in lowercase letters and hyphens, such as draft-reply.");
  if (typeof description !== "string" || !description) throw new Error("Add a description: it decides when the skill is used.");
  if (!EFFECTS.has(effect) || (effect === "skill") !== (name === SKILL_WRITER)) throw new Error('"effect" must be none or note.');
  if (!parts.body) throw new Error("Write what the skill should do under its header.");
  return { name, description, inputs: inputs && typeof inputs === "object" ? inputs : {}, effect, body: parts.body, text };
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${text.trim()}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

class SkillStore {
  /** @param {{ dataDir: string, root?: string, log?: Function }} options */
  constructor({ dataDir, root = ROOT, log = () => {} }) {
    this.builtIn = { skills: path.join(root, "skills"), planner: path.join(root, "prompts", PLANNER_FILE) };
    this.own = { skills: path.join(dataDir, "skills"), planner: path.join(dataDir, "prompts", PLANNER_FILE) };
    this.log = log;
  }

  _read(dir) {
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((file) => file.endsWith(".md") && SKILL_NAME.test(file.slice(0, -3)));
    } catch {
      return new Map();
    }
    const skills = new Map();
    for (const file of files) {
      try {
        const skill = parseSkill(fs.readFileSync(path.join(dir, file), "utf8"));
        if (skill.name === file.slice(0, -3)) skills.set(skill.name, skill);
      } catch (error) {
        this.log("Skill left out", { file, error: error.message });
      }
    }
    return skills;
  }

  /** Every skill, by name. origin: "built-in", "changed" (the user's copy of ours) or "own". */
  list() {
    const builtIn = this._read(this.builtIn.skills);
    const own = this._read(this.own.skills);
    return [...new Map([...builtIn, ...own]).values()]
      .map((skill) => ({ ...skill, origin: !own.has(skill.name) ? "built-in" : builtIn.has(skill.name) ? "changed" : "own" }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name) {
    return this.list().find((skill) => skill.name === name) ?? null;
  }

  /** Saves the user's own skill, or their changed copy of a built-in one. Throws when it can't be used. */
  save(text, { expect = null } = {}) {
    const skill = parseSkill(text);
    if (expect && skill.name !== expect) throw new Error(`Keep the name ${expect}. To make another skill, add a new one.`);
    write(path.join(this.own.skills, `${skill.name}.md`), skill.text);
    return this.get(skill.name);
  }

  /** Where the user's own copy is, or null when there's none to remove. */
  ownFile(name) {
    if (!SKILL_NAME.test(String(name))) return null;
    const file = path.join(this.own.skills, `${name}.md`);
    return fs.existsSync(file) ? file : null;
  }

  planner() {
    try {
      return { text: fs.readFileSync(this.own.planner, "utf8"), changed: true };
    } catch {
      return { text: fs.readFileSync(this.builtIn.planner, "utf8"), changed: false };
    }
  }

  savePlanner(raw) {
    const text = String(raw ?? "").trim();
    if (text.length > MAX_FILE_CHARS * 2) throw new Error("That prompt is too long.");
    const missing = PLANNER_SLOTS.filter((slot) => !text.includes(slot));
    if (missing.length) throw new Error(`Keep ${missing.join(" and ")} in the prompt: the app fills it in.`);
    write(this.own.planner, text);
    return this.planner();
  }

  ownPlannerFile() {
    return fs.existsSync(this.own.planner) ? this.own.planner : null;
  }
}

module.exports = { SkillStore, parseSkill, SKILL_WRITER };
