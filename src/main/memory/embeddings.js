// Turns text into vectors, so memory can be searched by meaning and not only by word
// (PRD Phase 3 → Memory). Through OpenRouter with the same key and the same privacy
// setting as the model: with private providers only, a provider that keeps or trains on
// what it's sent is never used.
//
// The model was picked by a test of 30 made-up notes and 30 questions in English and
// Hinglish (D26): it found the right note first every time, answered in about 0.6 s, and
// left the widest gap between a right match and a wrong one.

const { OPENROUTER_BASE_URL } = require("../brain/model");

const EMBEDDING_MODEL = "perplexity/pplx-embed-v1-4b";
const DIMENSIONS = 1024;
const MAX_TEXTS = 64;
const MAX_CHARS = 6_000;
const TIMEOUT_MS = 20_000;

class EmbeddingError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Scaled to length 1, so comparing two vectors is a plain sum of products. */
function unit(values) {
  const vector = Float32Array.from(values);
  let sum = 0;
  for (const value of vector) sum += value * value;
  const length = Math.sqrt(sum) || 1;
  for (let i = 0; i < vector.length; i++) vector[i] /= length;
  return vector;
}

/** How alike two unit vectors are: 1 the same, about 0 unrelated. */
function similarity(a, b) {
  if (a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

const toBlob = (vector) => new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
/** A copy, because SQLite's buffer isn't aligned for floats. */
const fromBlob = (blob) => new Float32Array(Uint8Array.from(blob).buffer);

/**
 * @param {{ getKey: () => string | null, privateOnly?: () => boolean, fetchFn?: typeof fetch,
 *   model?: string, dimensions?: number }} options
 */
function createEmbedder({ getKey, privateOnly = () => true, fetchFn = globalThis.fetch, model = EMBEDDING_MODEL, dimensions = DIMENSIONS }) {
  /** @param {string[]} texts @returns {Promise<Float32Array[]>} one unit vector per text, in order */
  async function embed(texts, { timeoutMs = TIMEOUT_MS } = {}) {
    const key = getKey();
    if (!key) throw new EmbeddingError("NO_KEY", "No OpenRouter key");
    const vectors = [];
    for (let start = 0; start < texts.length; start += MAX_TEXTS) {
      // Without its full stop a note sits closer to the questions it answers (25 of 28 found, not 23).
      const input = texts.slice(start, start + MAX_TEXTS).map((text) => String(text).slice(0, MAX_CHARS).replace(/[.\s]+$/, "") || " ");
      let response;
      try {
        response = await fetchFn(`${OPENROUTER_BASE_URL}/embeddings`, {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model, input, dimensions, ...(privateOnly() ? { provider: { data_collection: "deny" } } : {}) }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        throw new EmbeddingError("NETWORK", error?.name === "TimeoutError" ? "Memory search took too long" : "Couldn't reach OpenRouter");
      }
      if (!response.ok) throw new EmbeddingError(`HTTP_${response.status}`, `OpenRouter answered ${response.status} for memory search`);
      const data = (await response.json())?.data;
      if (!Array.isArray(data) || data.length !== input.length) throw new EmbeddingError("BAD_ANSWER", "Memory search got an odd answer");
      for (const entry of [...data].sort((a, b) => a.index - b.index)) vectors.push(unit(entry.embedding));
    }
    return vectors;
  }
  return { embed, name: `${model}@${dimensions}` };
}

module.exports = { createEmbedder, fromBlob, similarity, toBlob, unit, EmbeddingError, EMBEDDING_MODEL, DIMENSIONS };
