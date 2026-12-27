// Structured answers as plain JSON text. OpenRouter routes with require_parameters on
// (PRD D12), and for some models no provider takes response_format or a forced
// tool_choice: a plain-text request asking for JSON works with every model.

/**
 * The first JSON object in a model's answer, checked against a zod schema.
 * Tolerates code fences, reasoning tags and words around the object.
 * @template T
 * @param {string} text
 * @param {import("zod").ZodType<T>} schema
 * @returns {T | null}
 */
function parseJsonAnswer(text, schema) {
  const cleaned = String(text ?? "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/```(?:json)?/gi, "");
  const start = cleaned.indexOf("{");
  if (start === -1) return null;
  // Try the longest candidate first, then shorter ones ending at an earlier "}".
  for (let end = cleaned.lastIndexOf("}"); end > start; end = cleaned.lastIndexOf("}", end - 1)) {
    let value;
    try {
      value = JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      continue;
    }
    const checked = schema.safeParse(value);
    return checked.success ? checked.data : null;
  }
  return null;
}

module.exports = { parseJsonAnswer };
