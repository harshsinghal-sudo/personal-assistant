// The assistant's language model, through OpenRouter's Chat Completions API (PRD D3).

const { createOpenAI } = require("@ai-sdk/openai");

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

class ModelSetupError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * A call's reasoning budget, as a request header the fetch wrapper turns into
 * OpenRouter's reasoning setting: "off", or the most reasoning tokens. Background
 * calls (awake mode) use it so a reasoning model doesn't spend the whole output budget
 * thinking and answer nothing.
 */
const REASONING_HEADER = "x-assistant-reasoning";

/** Takes the reasoning header off a request's headers; returns its value. */
function takeReasoning(headers) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    const value = headers.get(REASONING_HEADER);
    headers.delete(REASONING_HEADER);
    return value;
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== REASONING_HEADER) continue;
    const value = headers[key];
    delete headers[key];
    return value;
  }
  return null;
}

function reasoningSetting(value) {
  if (value === "off") return { enabled: false };
  const tokens = Number(value);
  return Number.isInteger(tokens) && tokens > 0 ? { max_tokens: tokens } : null;
}

/**
 * Adds OpenRouter's provider preferences to each request (PRD D12):
 *   require_parameters: only providers that support every setting sent (tools,
 *                       temperature), so a request isn't quietly routed to one that
 *                       ignores them.
 *   data_collection:    with privateOnly, only providers that neither store nor train
 *                       on prompts.
 * And a call's reasoning budget (REASONING_HEADER). A model with no provider that takes
 * it is asked again without it.
 */
function withProviderPreferences(fetchFn, { privateOnly, requireParameters = true }) {
  return async (input, init = {}) => {
    if (init.method !== "POST" || typeof init.body !== "string") return fetchFn(input, init);
    const headers = init.headers && typeof init.headers.get !== "function" ? { ...init.headers } : init.headers;
    const reasoning = reasoningSetting(takeReasoning(headers));
    let body;
    try {
      body = JSON.parse(init.body);
    } catch {
      // Not JSON: send as is.
      return fetchFn(input, { ...init, headers });
    }
    if (privateOnly || requireParameters) {
      body.provider = {
        ...(body.provider ?? {}),
        ...(requireParameters ? { require_parameters: true } : {}),
        ...(privateOnly ? { data_collection: "deny" } : {}),
      };
    }
    if (!reasoning) return fetchFn(input, { ...init, headers, body: JSON.stringify(body) });
    const response = await fetchFn(input, { ...init, headers, body: JSON.stringify({ ...body, reasoning }) });
    if (response.status !== 404) return response;
    const text = await response.clone().text().catch(() => "");
    if (!/No endpoints found/i.test(text)) return response;
    return fetchFn(input, { ...init, headers, body: JSON.stringify(body) });
  };
}

/**
 * @param {{ apiKey: string | null, model: string, privateOnly: boolean, fetchFn?: typeof fetch }} options
 */
function createOpenRouterModel({ apiKey, model, privateOnly, fetchFn = globalThis.fetch }) {
  if (!apiKey) {
    throw new ModelSetupError("NO_KEY", "Add your OpenRouter API key in Settings to get answers.");
  }
  const provider = createOpenAI({
    apiKey,
    baseURL: OPENROUTER_BASE_URL,
    fetch: withProviderPreferences(fetchFn, { privateOnly }),
  });
  // OpenRouter implements Chat Completions, not the Responses API.
  return provider.chat(model);
}

/** Words a failed model call for the user. Never includes the key. */
function describeModelError(error) {
  if (error?.code === "NO_KEY") return error.message;
  const inner = error?.lastError ?? error?.cause ?? error;
  const status = inner?.statusCode ?? error?.statusCode;
  const body = String(inner?.responseBody ?? "");
  if (status === 401) return "OpenRouter didn't accept the API key. Check it in Settings.";
  if (status === 402) return "Your OpenRouter account is out of credit.";
  if (status === 429) return "OpenRouter is rate-limiting requests. Try again in a moment.";
  if (status === 404 && /requested parameters|require_parameters/i.test(body)) {
    return "No provider for this model supports what the assistant needs (tools and its request settings). Pick another model in Settings.";
  }
  if (status === 404 && /data policy|data_collection|No endpoints/i.test(body)) {
    return "No provider for this model meets the privacy setting (no storing or training on your data). Pick another model in Settings.";
  }
  if (status === 404 || status === 400) {
    if (/not a valid model|model.*not found|No endpoints/i.test(body)) {
      return "OpenRouter doesn't know this model. Pick another one in Settings.";
    }
  }
  if (status >= 500) return "OpenRouter had a problem answering. Try again.";
  if (!status && /fetch failed|ENOTFOUND|ECONNREFUSED|network/i.test(String(inner?.message ?? ""))) {
    return "Couldn't reach OpenRouter. Check the internet connection.";
  }
  return "Something went wrong getting an answer. Try again.";
}

module.exports = {
  createOpenRouterModel,
  describeModelError,
  withProviderPreferences,
  REASONING_HEADER,
  ModelSetupError,
  OPENROUTER_BASE_URL,
};
