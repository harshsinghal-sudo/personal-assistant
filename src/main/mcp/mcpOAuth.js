// Sign-in for MCP servers on the internet: the OAuth authorization-code flow
// with PKCE, run through the app's loopback flow (oauthLoopbackFlow.js), and
// an encrypted store for what each sign-in returns. Tokens stay in the main
// process; the renderer only ever learns whether a server is signed in.
//
// Endpoints come from the server itself (RFC 9728 protected-resource metadata,
// then RFC 8414 / OpenID discovery on its authorization server). A server that
// lets clients register themselves (RFC 7591, as most MCP servers do) needs
// nothing more: the app registers on first sign-in. Slack's and Google's MCP
// servers don't allow that, so they sign in with the app that comes with this repo
// (sharedApps.js), or with one the user creates.

const fs = require("fs");
const path = require("path");

const FETCH_TIMEOUT_MS = 15_000;
// A token this close to expiring is renewed before use.
const REFRESH_MARGIN_MS = 60_000;
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const MAX_JSON_BYTES = 1_000_000;
// Where a self-registered client's sign-in comes back to. Fixed, because the
// registration names it before the sign-in starts.
const REGISTERED_REDIRECT_URI = "http://127.0.0.1:3119/oauth/callback";
const CLIENT_NAME = "Assistant (Mac)";

class McpAuthError extends Error {
  constructor(message, code, providerError) {
    super(message);
    this.name = "McpAuthError";
    this.code = code;
    if (providerError) this.providerError = providerError;
  }
}

/** https only, except plain http on this computer (local servers and tests). */
function isAllowedEndpoint(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

async function fetchJson(fetchFn, url, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetchFn(url, { ...init, signal: controller.signal, redirect: "error" });
    const text = await response.text();
    if (text.length > MAX_JSON_BYTES) return { status: response.status, json: null };
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, ok: response.ok, json };
  } finally {
    clearTimeout(timer);
  }
}

/** Where a server's sign-in happens: its authorization and token endpoints. */
async function discoverAuthorization(serverUrl, { fetchFn = globalThis.fetch } = {}) {
  const server = new URL(serverUrl);
  const resourcePath = server.pathname.replace(/\/$/, "");
  const resourceCandidates = [
    ...(resourcePath
      ? [`${server.origin}/.well-known/oauth-protected-resource${resourcePath}`]
      : []),
    `${server.origin}/.well-known/oauth-protected-resource`,
  ];
  let issuer = null;
  let scopes = [];
  for (const candidate of resourceCandidates) {
    const result = await fetchJson(fetchFn, candidate).catch(() => null);
    const first = result?.ok ? result.json?.authorization_servers?.[0] : null;
    if (typeof first === "string" && isAllowedEndpoint(first)) {
      issuer = first;
      const supported = result.json.scopes_supported;
      if (Array.isArray(supported)) scopes = supported.filter((s) => typeof s === "string").slice(0, 20);
      break;
    }
  }
  const authServer = new URL(issuer ?? server.origin);
  const issuerPath = authServer.pathname.replace(/\/$/, "");
  const metadataCandidates = [
    `${authServer.origin}/.well-known/oauth-authorization-server${issuerPath}`,
    `${authServer.origin}/.well-known/openid-configuration${issuerPath}`,
    ...(issuerPath ? [`${authServer.origin}${issuerPath}/.well-known/openid-configuration`] : []),
  ];
  for (const candidate of metadataCandidates) {
    const result = await fetchJson(fetchFn, candidate).catch(() => null);
    const json = result?.ok ? result.json : null;
    if (
      typeof json?.authorization_endpoint === "string" &&
      typeof json?.token_endpoint === "string" &&
      isAllowedEndpoint(json.authorization_endpoint) &&
      isAllowedEndpoint(json.token_endpoint)
    ) {
      const canRegister =
        typeof json.registration_endpoint === "string" && isAllowedEndpoint(json.registration_endpoint);
      return {
        authorizationEndpoint: json.authorization_endpoint,
        tokenEndpoint: json.token_endpoint,
        revocationEndpoint:
          typeof json.revocation_endpoint === "string" &&
          isAllowedEndpoint(json.revocation_endpoint)
            ? json.revocation_endpoint
            : null,
        ...(canRegister ? { registrationEndpoint: json.registration_endpoint } : {}),
        ...(scopes.length ? { scopes } : {}),
      };
    }
  }
  throw new McpAuthError("This server doesn't publish where to sign in", "DISCOVERY_FAILED");
}

/**
 * A token endpoint's answer as a token record. Slack answers 200 with
 * { ok: false, error } on failure, and some of its endpoints nest the user
 * token under authed_user.
 */
function parseTokenResponse(json, now = Date.now()) {
  if (!json || typeof json !== "object") {
    throw new McpAuthError("The sign-in server sent no token", "TOKEN_INVALID");
  }
  if (json.ok === false || typeof json.error === "string") {
    const error = typeof json.error === "string" ? json.error : "refused";
    throw new McpAuthError(`Sign-in refused: ${error}`, "TOKEN_REFUSED", error);
  }
  const source =
    typeof json.access_token === "string"
      ? json
      : typeof json.authed_user?.access_token === "string"
        ? json.authed_user
        : null;
  if (!source) throw new McpAuthError("The sign-in server sent no token", "TOKEN_INVALID");
  const expiresIn = Number(source.expires_in);
  return {
    accessToken: source.access_token,
    refreshToken: typeof source.refresh_token === "string" ? source.refresh_token : null,
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : null,
    scope: typeof source.scope === "string" ? source.scope : null,
  };
}

/** One encrypted file per server and kind ("client", "tokens") under userData/mcp-auth. */
class McpCredentialStore {
  constructor({ dir, encrypt, decrypt, fileSystem = fs }) {
    this.dir = dir;
    this.encrypt = encrypt;
    this.decrypt = decrypt;
    this.fs = fileSystem;
  }

  _file(name, kind) {
    return path.join(this.dir, `${name}.${kind}.bin`);
  }

  read(name, kind) {
    try {
      const blob = this.fs.readFileSync(this._file(name, kind));
      const { value } = this.decrypt(blob);
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  write(name, kind, value) {
    this.fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = this._file(name, kind);
    const temp = `${file}.${process.pid}.tmp`;
    this.fs.writeFileSync(temp, this.encrypt(JSON.stringify(value)), { mode: 0o600 });
    this.fs.renameSync(temp, file);
  }

  remove(name, kind) {
    try {
      this.fs.unlinkSync(this._file(name, kind));
    } catch {
      // Already gone.
    }
  }
}

function signInPage({ ok, title }) {
  // Lazy: the result page module is plain JS, but keep this file loadable in tests.
  const { renderOAuthResultPage } = require("../oauth/oauthResultPage");
  return renderOAuthResultPage({
    ok,
    title: ok ? `Signed in to ${title}` : `Sign-in to ${title} didn't finish`,
    body: ok
      ? "You can close this tab and go back to the assistant."
      : "Go back to the assistant and try again.",
  });
}

function defaultRunFlow(options) {
  return require("../oauth/oauthLoopbackFlow").runOAuthLoopbackFlow(options);
}

/** The loopback server's shape for a fixed redirect URI (providers that match it exactly). */
function loopbackOptions(redirectUri) {
  if (!redirectUri) return {};
  const url = new URL(redirectUri);
  return {
    redirectHost: url.hostname,
    ports: [Number(url.port)],
    callbackPath: url.pathname === "/" ? "" : url.pathname,
  };
}

/** Sign-in and tokens for one server. */
class McpOAuth {
  constructor({
    name,
    title = name,
    serverUrl,
    oauth = {},
    store,
    fetchFn = globalThis.fetch,
    now = Date.now,
    runFlow = defaultRunFlow,
    redirectUri = null,
  }) {
    this.name = name;
    this.title = title;
    this.serverUrl = serverUrl;
    this.oauth = oauth;
    this.store = store;
    this.fetchFn = fetchFn;
    this.now = now;
    this.runFlow = runFlow;
    /** Where a client this app registers itself is sent back to. */
    this.registeredRedirectUri = redirectUri ?? REGISTERED_REDIRECT_URI;
    this.clientName = redirectUri ? "Assistant" : CLIENT_NAME;
    this.refreshing = null;
    this.signInController = null;
  }

  /** Saves (or with no client ID, forgets) the app this server signs in with. */
  setClient({ clientId, clientSecret } = {}) {
    if (!clientId) {
      this.store.remove(this.name, "client");
      return;
    }
    this.store.write(this.name, "client", { clientId, clientSecret: clientSecret || null });
  }

  /**
   * The client this server signs in with: from mcp.json, else saved (from Settings or
   * registration), else the shared one that comes with the app. A saved copy of the
   * shared one counts as the shared one, so its owner signs in the way everyone does.
   */
  client() {
    if (typeof this.oauth.clientId === "string" && this.oauth.clientId) {
      return { clientId: this.oauth.clientId, clientSecret: this.oauth.clientSecret ?? null };
    }
    const saved = this.store.read(this.name, "client");
    const shared = this.oauth.sharedApp;
    // One registered for another address (the server moved) is no use here: register again.
    const elsewhere = saved?.registered && saved.redirectUri !== this.registeredRedirectUri;
    const hasSaved = typeof saved?.clientId === "string" && Boolean(saved.clientId) && !elsewhere;
    if (shared && (!hasSaved || saved.clientId === shared.clientId)) {
      return { clientId: shared.clientId, clientSecret: shared.clientSecret ?? null, shared: true };
    }
    if (!hasSaved) return null;
    return {
      clientId: saved.clientId,
      clientSecret: saved.clientSecret || null,
      ...(saved.registered ? { registered: true, redirectUri: saved.redirectUri } : {}),
    };
  }

  /** Registers this app with the server (RFC 7591) as a public client, and saves it. */
  async _register(registrationEndpoint, scopes) {
    const result = await fetchJson(this.fetchFn, registrationEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: this.clientName,
        redirect_uris: [this.registeredRedirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...(scopes.length ? { scope: scopes.join(" ") } : {}),
      }),
    }).catch(() => null);
    const clientId = result?.json?.client_id;
    if (!result || result.status >= 300 || typeof clientId !== "string" || !clientId) {
      throw new McpAuthError("The server wouldn't register this app", "REGISTRATION_FAILED");
    }
    const client = {
      clientId,
      clientSecret: typeof result.json.client_secret === "string" ? result.json.client_secret : null,
      registered: true,
      redirectUri: this.registeredRedirectUri,
    };
    this.store.write(this.name, "client", client);
    return client;
  }

  hasTokens() {
    return typeof this.store.read(this.name, "tokens")?.accessToken === "string";
  }

  async _endpoints() {
    if (this.oauth.authorizationUrl && this.oauth.tokenUrl) {
      return {
        authorizationEndpoint: this.oauth.authorizationUrl,
        tokenEndpoint: this.oauth.tokenUrl,
        revocationEndpoint: this.oauth.revocationUrl ?? null,
      };
    }
    return discoverAuthorization(this.serverUrl, { fetchFn: this.fetchFn });
  }

  async _postToken(tokenEndpoint, fields) {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value === "string" && value) body.set(key, value);
    }
    const result = await fetchJson(this.fetchFn, tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: body.toString(),
    });
    // A server that is down or busy hasn't refused anything: keep the sign-in.
    if (
      result.status >= 500 ||
      result.status === 429 ||
      result.json?.error === "temporarily_unavailable"
    ) {
      throw new McpAuthError(
        "The sign-in server is unavailable, try again later",
        "TOKEN_UNAVAILABLE"
      );
    }
    return parseTokenResponse(result.json, this.now());
  }

  /** Opens the browser to sign in, then saves the tokens. A newer sign-in replaces this one. */
  async signIn() {
    this.signInController?.abort();
    const controller = new AbortController();
    this.signInController = controller;
    let client = this.client();
    try {
      const endpoints = await this._endpoints();
      const scopes =
        Array.isArray(this.oauth.scopes) && this.oauth.scopes.length
          ? this.oauth.scopes
          : (endpoints.scopes ?? []);
      if (!client && endpoints.registrationEndpoint) {
        client = await this._register(endpoints.registrationEndpoint, scopes);
      }
      if (!client) throw new McpAuthError("Add the app's client ID first", "NOT_CONFIGURED");
      const record = await this.runFlow({
        errorParam: "mcp_error",
        ...loopbackOptions(client.redirectUri ?? this.oauth.redirectUri),
        renderResultPage: ({ ok }) => signInPage({ ok, title: this.title }),
        timeoutMs: SIGN_IN_TIMEOUT_MS,
        signal: controller.signal,
        buildAuthUrl: (redirectUri, state, codeChallenge) => {
          const url = new URL(endpoints.authorizationEndpoint);
          const params = {
            response_type: "code",
            client_id: client.clientId,
            redirect_uri: redirectUri,
            state,
            code_challenge: codeChallenge,
            code_challenge_method: "S256",
            ...(scopes.length ? { scope: scopes.join(this.oauth.scopeSeparator ?? " ") } : {}),
            ...(this.oauth.resourceParam ? { resource: this.serverUrl } : {}),
            ...(this.oauth.extraAuthParams ?? {}),
          };
          for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
          return url.toString();
        },
        handleCallback: (code, redirectUri, codeVerifier) =>
          this._postToken(endpoints.tokenEndpoint, {
            grant_type: "authorization_code",
            code,
            redirect_uri: redirectUri,
            client_id: client.clientId,
            client_secret: client.clientSecret,
            code_verifier: codeVerifier,
            ...(this.oauth.resourceParam ? { resource: this.serverUrl } : {}),
          }),
      });
      this.store.write(this.name, "tokens", {
        ...record,
        clientId: client.clientId,
        tokenEndpoint: endpoints.tokenEndpoint,
        revocationEndpoint: endpoints.revocationEndpoint,
      });
      return { scope: record.scope };
    } catch (error) {
      // A registration the server has since forgotten: register again next time.
      if (client?.registered && /invalid_client|unauthorized_client/.test(error.message)) {
        this.store.remove(this.name, "client");
      }
      throw error;
    } finally {
      if (this.signInController === controller) this.signInController = null;
    }
  }

  cancelSignIn() {
    this.signInController?.abort();
  }

  /**
   * A token to send, renewed first when it is about to expire (or the server
   * refused it). Null means the user has to sign in.
   */
  async getAccessToken({ forceRefresh = false } = {}) {
    const tokens = this.store.read(this.name, "tokens");
    if (typeof tokens?.accessToken !== "string") return null;
    const expiring =
      Number.isFinite(tokens.expiresAt) && tokens.expiresAt - REFRESH_MARGIN_MS <= this.now();
    if (!forceRefresh && !expiring) return tokens.accessToken;
    if (!tokens.refreshToken) return forceRefresh ? null : tokens.accessToken;
    if (!this.refreshing) {
      this.refreshing = this._refresh(tokens).finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  async _refresh(tokens) {
    const client = this.client();
    if (!client || client.clientId !== tokens.clientId) return null;
    try {
      const record = await this._postToken(tokens.tokenEndpoint, {
        grant_type: "refresh_token",
        refresh_token: tokens.refreshToken,
        client_id: client.clientId,
        client_secret: client.clientSecret,
      });
      // Google keeps the refresh token unless it sends a new one.
      this.store.write(this.name, "tokens", {
        ...tokens,
        ...record,
        refreshToken: record.refreshToken ?? tokens.refreshToken,
      });
      return record.accessToken;
    } catch (error) {
      if (error.code === "TOKEN_REFUSED") {
        // The grant is gone (revoked, expired): the user signs in again.
        this.store.remove(this.name, "tokens");
        return null;
      }
      throw error;
    }
  }

  /** Forgets the tokens, revoking them first where the provider allows (best effort). */
  async signOut() {
    const tokens = this.store.read(this.name, "tokens");
    this.store.remove(this.name, "tokens");
    // Slack's auth.revoke takes the access token; Google's revoke ends the grant by its refresh token.
    const token =
      this.oauth.revokeToken === "access"
        ? tokens?.accessToken
        : (tokens?.refreshToken ?? tokens?.accessToken);
    if (tokens?.revocationEndpoint && token) {
      await fetchJson(this.fetchFn, tokens.revocationEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }).toString(),
      }).catch(() => {});
    }
  }
}

module.exports = {
  McpAuthError,
  McpCredentialStore,
  McpOAuth,
  discoverAuthorization,
  isAllowedEndpoint,
  parseTokenResponse,
};
