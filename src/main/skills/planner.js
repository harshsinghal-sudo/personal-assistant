// Turns what the user wrote into a plan: which skills to run, in what order, with what
// (prompts/extract-actions.md). The model proposes; this file checks. A plan that names a
// skill or a result that doesn't exist is never run.

const { generateText } = require("ai");
const { z } = require("zod");
const { parseJsonAnswer } = require("../awake/json");
const { REASONING_HEADER } = require("../brain/model");
const { calendarLines } = require("../days");

const MAX_ACTIONS = 6;
const PLAN_TIMEOUT_MS = 60_000;

const list = z.array(z.string()).nullish().transform((value) => (value ?? []).map((text) => text.trim()).filter(Boolean).slice(0, 3));
const PLAN = z.object({
  status: z.enum(["ready", "ask", "none"]),
  instruction: z.string().nullish(),
  request: z.string().nullish(),
  actions: z.array(z.object({ id: z.string(), skill: z.string(), input: z.record(z.string(), z.unknown()).nullish() })).nullish(),
  question: z.object({ text: z.string().min(1), options: z.array(z.string()).nullish() }).nullish(),
  unsupported: list,
  suggestions: list,
});

const REFERENCE = /\$(material|last|a\d+)\b/g;

/**
 * Tells what the user pasted from what they asked. The model quotes the asking part; code
 * looks the quote up at either end of the message, and the rest is the material.
 */
function splitInput(text, instruction) {
  const whole = String(text ?? "").trim();
  const asked = String(instruction ?? "").trim();
  if (!asked || asked === whole) return { instruction: whole, material: "" };
  const spaces = asked.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  // Letters of any script: \W would take a Hindi transcript for punctuation, and drop it.
  const between = "[^\\p{L}\\p{M}\\p{N}]*";
  const end = whole.match(new RegExp(`^([\\s\\S]*?)${spaces}${between}$`, "u"));
  if (end?.[1].trim()) return { instruction: asked, material: end[1].trim() };
  const start = whole.match(new RegExp(`^${between}${spaces}([\\s\\S]*)$`, "u"));
  if (start?.[1].trim()) return { instruction: asked, material: start[1].trim() };
  return { instruction: asked, material: whole };
}

function describeNow(now, timeZone) {
  const at = new Intl.DateTimeFormat("en-US", { dateStyle: "full", timeStyle: "short", timeZone }).format(now);
  return `${at} (${timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone}). Days: ${calendarLines(now, timeZone)}.`;
}

function describeSkill({ name, description, inputs }) {
  const lines = Object.entries(inputs).map(([key, text]) => `  - ${key}: ${text}`);
  return [`## ${name}`, description, ...(lines.length ? ["Inputs:", ...lines] : [])].join("\n");
}

/** Fills the prompt's slots in one pass, so text put in one is never read as another. */
function fill(prompt, values) {
  return prompt.replace(/\{\{([A-Z_]+)\}\}/g, (slot, name) => (name in values ? values[name] || "none" : slot));
}

/** Checks a plan against what exists. @returns {string | null} what's wrong with it */
function problemWith(plan, { skills, material, last }) {
  if (plan.status === "ask") return plan.question ? null : "status is ask but question is empty";
  if (plan.status === "none") return null;
  const actions = plan.actions ?? [];
  if (!actions.length) return plan.unsupported.length ? null : "status is ready but there are no actions";
  if (actions.length > MAX_ACTIONS) return `there are more than ${MAX_ACTIONS} actions`;
  const done = new Set();
  for (const action of actions) {
    if (!skills.some((skill) => skill.name === action.skill)) return `there is no skill called ${action.skill}`;
    if (!/^a\d+$/.test(action.id) || done.has(action.id)) return `the action id ${action.id} is wrong or used twice`;
    for (const value of Object.values(action.input ?? {})) {
      for (const [, name] of String(value ?? "").matchAll(REFERENCE)) {
        if (name === "material" ? !material : name === "last" ? !last : !done.has(name)) return `$${name} doesn't exist at ${action.id}`;
      }
    }
    done.add(action.id);
  }
  return null;
}

/**
 * @param {{
 *   model: import("ai").LanguageModel, prompt: string, skills: object[], text: string,
 *   material?: string, earlier?: string, last?: string, about?: string, memory?: string, recent?: string,
 *   now: number, timeZone?: string, abortSignal?: AbortSignal,
 * }} options
 *   material: what to work on, when it came from a tool and not from the message
 *   earlier: something long the user pasted before in this chat, when this message has nothing pasted
 *   last: the assistant's last reply
 * @returns {Promise<{ status: string, instruction: string, material: string, request: string, actions: object[], question: object | null, unsupported: string[], suggestions: string[] }>}
 */
async function makePlan({ model, prompt, skills, text, material = "", earlier = "", last = "", about = "", memory = "", recent = "", now, timeZone, abortSignal }) {
  const system = fill(prompt, { SKILLS: skills.map(describeSkill).join("\n\n"), NOW: describeNow(now, timeZone), ABOUT_USER: about, MEMORY: memory, RECENT: recent });
  const given = material || earlier;
  const tag = material ? "material" : "earlier_material";
  const content = given ? `<${tag}>\n${given}\n</${tag}>\n<instruction>\n${text}\n</instruction>` : text;
  const messages = [{ role: "user", content }];
  let problem = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const timeout = AbortSignal.timeout(PLAN_TIMEOUT_MS);
    const answer = await generateText({
      model,
      system,
      messages,
      maxOutputTokens: 1_500,
      maxRetries: 1,
      abortSignal: abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout,
      headers: { [REASONING_HEADER]: "off" },
    });
    const plan = parseJsonAnswer(answer.text, PLAN);
    if (plan) {
      const parts = given ? { instruction: text, material: given } : splitInput(text, plan.instruction);
      problem = problemWith(plan, { skills, material: parts.material, last });
      if (!problem) {
        return {
          ...parts,
          status: plan.status,
          request: plan.request ?? "",
          actions: plan.status === "ready" ? (plan.actions ?? []) : [],
          question: plan.status === "ask" ? { text: plan.question.text.slice(0, 300), options: (plan.question.options ?? []).slice(0, 4).map((option) => option.slice(0, 80)) } : null,
          unsupported: plan.unsupported,
          suggestions: plan.suggestions,
        };
      }
    } else {
      problem = "it wasn't the JSON object asked for";
    }
    messages.push({ role: "assistant", content: answer.text.trim() || "(nothing)" }, { role: "user", content: `That plan can't be used: ${problem}. Answer again with only the corrected JSON object.` });
  }
  throw new Error(`No usable plan: ${problem}`);
}

module.exports = { makePlan, splitInput, describeNow, REFERENCE };
