// One person on the server: their own assistant (core.js) in their own folder, the browsers
// they have open, and the devices that get their notifications. The screens call the same
// channels as the Mac app's windows (ipc.js, mcpIpc.js), so both check requests in one place.

const { AsyncLocalStorage } = require("node:async_hooks");
const fs = require("node:fs");
const path = require("node:path");

const { createAssistant } = require("../main/core");
const { registerIpc } = require("../main/ipc");
const { registerMcpIpc, signInFailure } = require("../main/mcp/mcpIpc");
const { backUp } = require("./backup");
const { createCipher, deriveKey } = require("./keys");
const { PushDevices } = require("./push");

const BACKUP_CHECK_MS = 60 * 60 * 1000;
/** A browser this far behind isn't reading: it's dropped, and connects again. */
const MAX_UNREAD_BYTES = 2_000_000;

// What only makes sense on the Mac. The browser does its own copying and opening.
const MAC_ONLY = new Set(["mcp-open-config", "window:open-main", "panel:hide", "shell:open-external", "clipboard:write", "notebook:reveal"]);

/** What a request asked the browser to do: copy a text, open a link, show a chat. */
const request = new AsyncLocalStorage();
const ask = (effect) => request.getStore()?.effects.push(effect);

class Person {
  /**
   * @param {{
   *   id: string, config: ReturnType<typeof import("./config").readConfig>,
   *   signIns: import("./signIn").SignIns, pushKey: object, version: string,
   *   log: (message: string, meta?: object) => void, fetchFn?: typeof fetch,
   * }} options
   */
  constructor({ id, config, signIns, pushKey, version, log, fetchFn }) {
    this.id = id;
    this.signIns = signIns;
    this.dataDir = path.join(config.dataRoot, "people", id);
    this.log = (message, meta) => log(`[${id}] ${message}`, meta);
    /** @type {Set<import("node:http").ServerResponse>} */
    this.browsers = new Set();
    /** @type {Map<string, Function>} */
    this.handlers = new Map();

    const { encrypt, decrypt } = createCipher(deriveKey(config.masterKey, `person:${id}`));
    this.assistant = createAssistant({
      dataDir: this.dataDir,
      encrypt,
      decrypt,
      broadcast: (channel, payload) => this.broadcast(channel, payload),
      notify: (alert) => void this.devices.send(alert),
      copy: (text) => ask({ type: "copy", text }),
      open: (url) => ask({ type: "open", url }),
      log: this.log,
      signIn: {
        redirectUri: signIns.redirectUri,
        runFlow: signIns.flowFor(id, (url, state) => request.getStore()?.signIn?.(url, state)),
        sharedApps: config.connectApps,
      },
    });
    this.devices = new PushDevices({
      file: path.join(this.dataDir, "push.bin"),
      encrypt,
      decrypt,
      pushKey,
      contact: config.url.origin,
      fetchFn,
      log: this.log,
    });
    this._register(version);
  }

  _register(version) {
    const { assistant } = this;
    const { settings } = assistant;
    const ipcMain = { handle: (channel, handler) => this.handlers.set(channel, handler) };
    const app = {
      state: () => ({
        settings: settings.get(),
        apiKeySource: assistant.apiKeySource(),
        hotkey: { ok: true, error: null },
        version,
        dataDir: "",
      }),
      apiKey: assistant.apiKey,
      updateSettings: (patch) => {
        const before = settings.get();
        const next = settings.update(patch);
        this.broadcast("settings:changed", app.state());
        assistant.settingsChanged(before, next);
        return settings.get();
      },
      showMain: (route = {}) => ask({ type: "navigate", route }),
      hidePanel: () => {},
      openExternal: () => {},
    };
    registerIpc({
      ipcMain,
      isTrustedSender: () => true, // the session was checked before the call got here (app.js)
      app,
      appKeys: assistant.appKeys,
      secrets: assistant.secrets,
      brain: assistant.brain,
      cards: assistant.cards,
      store: assistant.store,
      memory: assistant.memoryApi,
      toolManager: assistant.toolManager,
      awake: assistant.awake,
      skills: assistant.skills,
      // There's no Trash here: the page asks first.
      trash: (file) => fs.promises.rm(file),
      writeClipboard: () => {},
      log: this.log,
    });
    registerMcpIpc({ ipcMain, manager: assistant.toolManager, shell: null, log: this.log });
    for (const channel of MAC_ONLY) this.handlers.delete(channel);
    // The Mac waits for the browser; here the browser itself has to leave and come back.
    this.handlers.set("mcp-sign-in", (_event, name) => this._startSignIn(name));
  }

  /**
   * Runs one of the screens' calls.
   * @returns {Promise<{ result: unknown, effects: object[] } | null>} null: no such call
   */
  async call(channel, args) {
    const handler = this.handlers.get(channel);
    if (!handler) return null;
    const effects = [];
    const result = await request.run({ effects }, () => handler({}, ...args));
    return { result: result ?? null, effects: [...effects] };
  }

  /** Answers with where to send the browser, or with why it can't sign in. */
  async _startSignIn(name) {
    if (typeof name !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(name)) return { ok: false, code: "invalid" };
    let opened;
    const where = new Promise((resolve) => {
      opened = (url, state) => resolve({ url, state });
    });
    const finished = request
      .run({ effects: [], signIn: opened }, () => this.assistant.toolManager.signIn(name))
      .then(
        () => ({ ok: true, name }),
        (error) => {
          this.log("MCP sign-in failed", { server: name, code: error.code, error: error.message });
          return { ...signInFailure(error), name };
        }
      );
    const first = await Promise.race([where, finished]);
    if (!first.url) return first;
    this.signIns.follow(first.state, finished);
    return { ok: true, redirect: first.url };
  }

  // Browsers --------------------------------------------------------------------------

  /** Keeps a browser up to date until it goes away (server-sent events). */
  connect(response) {
    this.browsers.add(response);
    response.on("close", () => this.browsers.delete(response));
  }

  broadcast(channel, payload) {
    if (!this.browsers.size) return;
    const line = `data: ${JSON.stringify({ channel, payload })}\n\n`;
    for (const response of this.browsers) this._write(response, line);
  }

  /** Something on the line now and then, so nothing between here and the phone hangs up. */
  ping() {
    for (const response of this.browsers) this._write(response, ": still here\n\n");
  }

  _write(response, line) {
    if (response.writableLength > MAX_UNREAD_BYTES) response.destroy();
    else response.write(line);
  }

  // Running ---------------------------------------------------------------------------

  start() {
    this.assistant.start();
    const check = () => {
      try {
        if (backUp(this.assistant.store.db, this.dataDir)) this.log("Backed up");
      } catch (error) {
        this.log("Backup failed", { error: String(error?.message ?? error).slice(0, 200) });
      }
    };
    check();
    this.backups = setInterval(check, BACKUP_CHECK_MS);
    this.backups.unref?.();
  }

  stop() {
    clearInterval(this.backups);
    for (const response of this.browsers) response.end();
    this.assistant.stop();
  }
}

module.exports = { Person };
