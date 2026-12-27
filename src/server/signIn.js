// Signing a tool server in (Slack, Google) when the assistant runs on a server. The Mac
// app waits for the browser on a local port (oauth/oauthLoopbackFlow.js); here the browser
// comes back to the server's own address, /oauth/callback, and what it brings is matched
// to the sign-in that sent it by an unguessable state. Same contract as the Mac's flow, so
// everything after it (codes, tokens, renewing) is the same code.

const crypto = require("node:crypto");

const CALLBACK_PATH = "/oauth/callback";

const codedError = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

class SignIns {
  /** @param {{ origin: string }} options the server's address, "https://…" */
  constructor({ origin }) {
    this.redirectUri = `${origin}${CALLBACK_PATH}`;
    /** @type {Map<string, { personId: string, answer: Function, finished: Promise<object> | null }>} */
    this.waiting = new Map();
  }

  /**
   * The flow one person's tool servers sign in with.
   * @param {string} personId
   * @param {(url: string, state: string) => void} onUrl told where to send the browser
   */
  flowFor(personId, onUrl) {
    return ({ buildAuthUrl, handleCallback, timeoutMs, signal = null }) => {
      if (signal?.aborted) return Promise.reject(codedError("oauth_cancelled", "OAuth flow cancelled"));
      return new Promise((resolve, reject) => {
        const codeVerifier = crypto.randomBytes(32).toString("base64url");
        const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
        const state = crypto.randomBytes(32).toString("base64url");
        const end = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
          this.waiting.delete(state);
        };
        const cancel = () => {
          end();
          reject(codedError("oauth_cancelled", "OAuth flow cancelled"));
        };
        const timer = setTimeout(() => {
          end();
          reject(codedError("oauth_timeout", "OAuth flow timed out"));
        }, timeoutMs);
        timer.unref?.();
        signal?.addEventListener("abort", cancel, { once: true });
        // One answer per sign-in: it stops waiting before the code is used.
        const answer = ({ code, error }) => {
          end();
          if (error) reject(codedError("oauth_denied", `OAuth error: ${error}`, { providerError: error }));
          else handleCallback(code, this.redirectUri, codeVerifier).then(resolve, reject);
        };
        this.waiting.set(state, { personId, answer, finished: null });
        onUrl(buildAuthUrl(this.redirectUri, state, codeChallenge), state);
      });
    };
  }

  /** The whole sign-in this state belongs to, so the callback can wait until it's saved. */
  follow(state, finished) {
    const entry = this.waiting.get(state);
    if (entry) entry.finished = finished;
  }

  /**
   * The browser is back from Slack or Google. Only the person who started the sign-in can
   * finish it: otherwise a link sent to someone else would connect their account to it.
   * @returns {Promise<object | null>} what the sign-in came to, or null when it isn't one
   */
  async finish(personId, params) {
    const entry = this.waiting.get(params.get("state") ?? "");
    const code = params.get("code");
    const error = params.get("error");
    if (!entry || entry.personId !== personId || (!code && !error)) return null;
    const { finished } = entry;
    entry.answer({ code, error });
    return finished;
  }
}

module.exports = { SignIns, CALLBACK_PATH };
