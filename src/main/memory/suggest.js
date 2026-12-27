// Suggestions for About me (PRD v5.0, Context → First-run setup). The user types a
// work area in plain words; the model proposes a one-line description and the words
// people actually write about it in Slack. The user edits them before saving.

const { generateText, Output } = require("ai");
const { z } = require("zod");
const { LIMITS } = require("./profile");

const SUGGESTION = z.object({
  description: z.string().describe("One line: what this work area covers, in plain words"),
  terms: z
    .array(z.string())
    .describe("Words and short phrases people write in Slack messages about this area"),
});

/**
 * @param {{
 *   model: import("ai").LanguageModel,
 *   name: string,
 *   description?: string,
 *   about?: string,
 *   abortSignal?: AbortSignal,
 * }} options
 * @returns {Promise<{ description: string, terms: string[] }>}
 */
async function suggestWorkArea({ model, name, description = "", about = "", abortSignal }) {
  const area = String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  if (!area) throw new Error("Name the work area first.");
  const { output } = await generateText({
    model,
    // No temperature: Claude Haiku 5.5 on OpenRouter accepts none (PRD D12).
    maxOutputTokens: 600,
    maxRetries: 1,
    abortSignal,
    output: Output.object({ schema: SUGGESTION }),
    system: [
      "You help set up a personal assistant that searches the user's work Slack.",
      "Given one of the user's work areas, write a one-line description of it and up to 12 search terms.",
      "Terms are the words people actually type in Slack messages about this area: abbreviations, product and vendor names, jargon, and common variants.",
      "Slack's keyword search matches whole words, so each term is one word or a short phrase in double quotes. No hashtags, no explanations.",
    ].join(" "),
    prompt: [
      `Work area: ${area}`,
      description ? `What the user said about it: ${String(description).slice(0, LIMITS.description)}` : "",
      about ? `About the user:\n${about}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
  });
  const seen = new Set();
  const terms = [];
  for (const raw of output?.terms ?? []) {
    let term = String(raw).replace(/\s+/g, " ").trim().replace(/^#/, "");
    // Slack matches a phrase only when it's quoted.
    if (term.includes(" ") && !/^".*"$/.test(term)) term = `"${term.replace(/"/g, "")}"`;
    term = term.slice(0, LIMITS.term);
    if (!term || seen.has(term.toLowerCase())) continue;
    seen.add(term.toLowerCase());
    terms.push(term);
    if (terms.length >= LIMITS.terms) break;
  }
  return {
    description: String(output?.description ?? "").replace(/\s+/g, " ").trim().slice(0, LIMITS.description),
    terms,
  };
}

module.exports = { suggestWorkArea, SUGGESTION };
