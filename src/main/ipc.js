// The channels the windows use. Every handler checks its arguments, and only the
// app's own windows may call them.

const { parseSkill } = require("./skills/skillStore");

const MAX_KEY_CHARS = 400;
const OPENROUTER_KEY_URL = "https://openrouter.ai/api/v1/key";

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isId = (value) => typeof value === "string" && /^[A-Za-z0-9-]{1,64}$/.test(value);

/**
 * @param {{
 *   ipcMain: Electron.IpcMain,
 *   isTrustedSender: (event: Electron.IpcMainInvokeEvent) => boolean,
 *   app: { state: () => object, apiKey: () => string | null, updateSettings: (patch: object) => object, showMain: (route?: object) => void, hidePanel: () => void, openExternal: (url: string) => void },
 *   appKeys: import("./secrets").SecretStore,
 *   secrets: import("./secrets").SecretStore,
 *   brain: import("./brain/brain").Brain,
 *   cards: import("./brain/cards").CardBroker,
 *   store: import("./store").ChatStore,
 *   memory: {
 *     profile: import("./memory/profile").ProfileStore,
 *     notes: import("./memory/notes").NotesStore,
 *     all: import("./memory/memory").Memory,
 *     directory: import("./memory/directory").DirectoryStore,
 *     changed: () => void,
 *     fillFromSlack: () => Promise<object>,
 *     suggestArea: (request: { name: string, description?: string }) => Promise<object>,
 *   },
 *   toolManager: import("./mcp/mcpManager").McpManager,
 *   awake?: import("./awake/awake").Awake | null,
 *   skills?: import("./skills/skills").Skills | null,
 *   trash?: (file: string) => Promise<void>,
 *   reveal?: (file: string) => void,
 *   writeClipboard: (text: string) => void,
 *   fetchFn?: typeof fetch,
 *   log: (message: string, meta?: object) => void,
 * }} deps
 */
function registerIpc({
  ipcMain,
  isTrustedSender,
  app,
  appKeys,
  secrets,
  brain,
  cards,
  store,
  memory,
  toolManager,
  awake = null,
  skills = null,
  trash = async () => {},
  reveal = () => {},
  writeClipboard,
  fetchFn = globalThis.fetch,
  log,
}) {
  const handle = (channel, handler) =>
    ipcMain.handle(channel, async (event, ...args) => {
      if (!isTrustedSender(event)) throw new Error("Not allowed");
      return handler(...args);
    });

  handle("app:state", () => app.state());
  handle("settings:update", (patch) => {
    if (!isPlainObject(patch)) return { ok: false, error: "Invalid settings" };
    try {
      return { ok: true, settings: app.updateSettings(patch) };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });

  // The OpenRouter key: saved encrypted, never sent back to a window.
  handle("apikey:set", (value) => {
    if (typeof value !== "string" || !value.trim() || value.trim().length > MAX_KEY_CHARS) {
      return { ok: false, error: "Paste the whole key." };
    }
    appKeys.set("openrouter", value.trim());
    return { ok: true };
  });
  handle("apikey:clear", () => {
    appKeys.remove("openrouter");
    return { ok: true };
  });
  handle("apikey:test", async () => {
    const key = app.apiKey();
    if (!key) return { ok: false, error: "No key saved." };
    try {
      const response = await fetchFn(OPENROUTER_KEY_URL, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 401) return { ok: false, error: "OpenRouter didn't accept this key." };
      if (!response.ok) return { ok: false, error: `OpenRouter answered ${response.status}.` };
      return { ok: true };
    } catch {
      return { ok: false, error: "Couldn't reach OpenRouter." };
    }
  });

  // Secrets for tool servers: names out, values only in.
  handle("secrets:list", () => secrets.names());
  handle("secrets:set", (request) => {
    if (!isPlainObject(request)) return { ok: false, error: "Invalid secret" };
    try {
      secrets.set(request.name, request.value);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
  handle("secrets:remove", (name) => {
    if (typeof name === "string") secrets.remove(name);
    return { ok: true };
  });

  handle("turn:send", (request) => {
    if (!isPlainObject(request)) return { ok: false, code: "INVALID" };
    const chatId = isId(request.chatId) ? request.chatId : null;
    return brain.send({ chatId, text: request.text });
  });
  handle("turn:stop", (turnId) => (isId(turnId) ? brain.stop(turnId) : false));
  handle("turn:live", () => brain.liveTurns());
  handle("card:answer", (request) => {
    if (!isPlainObject(request) || !isId(request.cardId)) return false;
    return cards.answer(request.cardId, request.response);
  });

  handle("chats:list", () => store.listChats());
  handle("chats:get", (id) => (isId(id) ? store.getChat(id) : null));
  handle("chats:delete", (id) => {
    if (isId(id)) store.deleteChat(id);
    return true;
  });

  // About me: only the user changes it, from Settings.
  handle("profile:get", () => memory.profile.get());
  handle("profile:save", (input) => {
    if (!isPlainObject(input)) return { ok: false, error: "Invalid profile" };
    try {
      const profile = memory.profile.save(input);
      memory.changed();
      return { ok: true, profile };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
  handle("profile:fill-from-slack", async () => {
    try {
      return await memory.fillFromSlack();
    } catch (error) {
      log("Fill from Slack failed", { error: String(error?.message ?? error).slice(0, 200) });
      return { ok: false, error: "Couldn't reach Slack. Check Tool servers." };
    }
  });
  handle("profile:suggest-area", (request) => {
    if (!isPlainObject(request) || typeof request.name !== "string" || !request.name.trim()) {
      return { ok: false, error: "Name the work area first." };
    }
    const description = typeof request.description === "string" ? request.description : "";
    return memory.suggestArea({ name: request.name, description });
  });

  // What the assistant keeps (the Memory page): the user can see, change and delete all of it.
  const isRowId = (value) => Number.isInteger(value) && value > 0;
  const changed = (ok) => {
    if (ok) memory.changed();
    return Boolean(ok);
  };
  handle("notes:add", (request) => {
    const { text, area } = isPlainObject(request) ? request : { text: request };
    if (typeof text !== "string") return { ok: false, error: "Invalid note" };
    const result = memory.notes.add(text, { source: "added", area: area === "personal" ? "personal" : "work" });
    if (!result.ok) return { ok: false, error: result.message };
    memory.changed();
    void memory.all.search.fill();
    return { ok: true, note: result.note };
  });
  handle("notes:remove", (id) => changed(isRowId(id) && memory.notes.remove(id)));
  handle("notes:area", (request) => changed(isPlainObject(request) && isRowId(request.id) && memory.notes.setArea(request.id, request.area)));
  // Undo from a reply: whatever it just kept, moved, closed or forgot is put back as it was.
  handle("notes:undo", async (request) => {
    if (isPlainObject(request) && request.action === "saved-note") return { ok: await trashFile(skills?.notebook.file(request.file)) };
    if (!isPlainObject(request) || !isRowId(request.id)) return { ok: false };
    const { action, id, text, from } = request;
    const ok = memory.all.undo({ action, id, text, from });
    if (ok && ["tracked", "moved", "closed"].includes(action)) awake?.plateChanged(id);
    return { ok: changed(ok) };
  });
  // Saved notes and skills (skills/): Markdown files the user can read, change and delete.
  async function trashFile(file) {
    if (!file) return false;
    try {
      await trash(file);
      skills.changed();
      return true;
    } catch (error) {
      log("Couldn't move a file to the Trash", { error: String(error?.message ?? error).slice(0, 200) });
      return false;
    }
  }
  if (skills) {
    const attempt = (work) => {
      try {
        work();
        skills.changed();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    };
    handle("notebook:list", () => skills.notebook.list());
    handle("notebook:remove", (id) => trashFile(skills.notebook.file(id)));
    handle("notebook:reveal", (id) => {
      const file = skills.notebook.file(id);
      if (file) reveal(file);
      return Boolean(file);
    });
    handle("skills:list", () => ({
      skills: skills.store.list().map(({ name, description, effect, origin, text }) => ({ name, description, effect, origin, text })),
      planner: skills.store.planner(),
    }));
    handle("skills:save", (request) => {
      if (!isPlainObject(request) || typeof request.text !== "string") return { ok: false, error: "Invalid skill" };
      const expect = typeof request.name === "string" ? request.name : null;
      return attempt(() => {
        const made = parseSkill(request.text);
        if (!expect && skills.store.get(made.name)) throw new Error(`There's already a skill called ${made.name}.`);
        skills.store.save(request.text, { expect });
      });
    });
    // Deletes the user's own skill, or puts a changed built-in one back.
    handle("skills:remove", (name) => trashFile(skills.store.ownFile(name)));
    handle("skills:save-planner", (text) => (typeof text === "string" ? attempt(() => skills.store.savePlanner(text)) : { ok: false, error: "Invalid prompt" }));
    handle("skills:restore-planner", () => trashFile(skills.store.ownPlannerFile()));
  }

  handle("memory:overview", () => ({
    ...memory.all.overview(),
    learned: awake?.learned() ?? null,
    directory: memory.directory.stats(),
  }));
  handle("memory:search", async (text) => {
    if (typeof text !== "string" || text.trim().length < 2) return [];
    return memory.all.recall(text.trim().slice(0, 300));
  });
  handle("memory:remove-moment", (id) => changed(isRowId(id) && memory.all.episodes.remove(id)));
  handle("memory:forget", (what) => {
    if (!["facts", "past", "everything"].includes(what)) return false;
    memory.all.forget(what);
    if (what === "everything") {
      awake?.importance.store.clear({ rules: true });
      memory.directory.clear();
    }
    return changed(true);
  });

  // What the user is carrying (On your plate).
  const matters = memory.all?.matters;
  const plateChanged = (id, ok) => {
    if (ok) awake?.plateChanged(id);
    return changed(ok);
  };
  handle("plate:add", (request) => {
    if (!isPlainObject(request) || typeof request.what !== "string") return { ok: false, error: "Say what it is." };
    const added = matters.add({
      kind: ["promise", "waiting", "todo"].includes(request.kind) ? request.kind : "todo",
      what: request.what,
      who: typeof request.who === "string" ? request.who : null,
      area: request.area === "personal" ? "personal" : "work",
      dueAt: Number.isFinite(request.dueAt) ? request.dueAt : null,
      source: "added",
    });
    if (!added) return { ok: false, error: "Say what it is, in a few words." };
    plateChanged(added.id, true);
    return { ok: true, id: added.id };
  });
  handle("plate:update", (request) => {
    if (!isPlainObject(request) || !isRowId(request.id)) return false;
    const patch = {};
    if (typeof request.what === "string") patch.what = request.what;
    if (request.dueAt === null || Number.isFinite(request.dueAt)) patch.dueAt = request.dueAt;
    return plateChanged(request.id, matters.update(request.id, patch));
  });
  handle("plate:done", (id) => isRowId(id) && plateChanged(id, matters.finish(id)));
  handle("plate:drop", (id) => isRowId(id) && plateChanged(id, matters.drop(id)));
  handle("plate:reopen", (id) => isRowId(id) && plateChanged(id, matters.reopen(id)));

  // Awake mode: the For you page and its settings (PRD Phase 2).
  const isBriefId = (value) => Number.isInteger(value) && value > 0;
  if (awake) {
    handle("briefs:list", () => awake.list());
    handle("briefs:go", async (request) => {
      if (!isPlainObject(request) || !isBriefId(request.id)) return { ok: false, error: "Invalid request" };
      const text = typeof request.text === "string" ? request.text.slice(0, 5_000) : undefined;
      return awake.go(request.id, text);
    });
    handle("briefs:snooze", (request) => {
      if (!isPlainObject(request) || !isBriefId(request.id) || !Number.isFinite(request.until)) return { ok: false, error: "Invalid request" };
      return awake.snooze(request.id, request.until);
    });
    handle("briefs:done", (id) => (isBriefId(id) ? awake.done(id) : false));
    // What the user says about a ranking, which is what it learns from most.
    handle("briefs:dismiss", (id) => (isBriefId(id) ? awake.dismiss(id) : { ok: false, effect: "away", offer: [] }));
    handle("briefs:promote", (id) => (isBriefId(id) ? awake.promote(id) : { ok: false, effect: "away", offer: [] }));
    handle("briefs:undo-feedback", (id) => isBriefId(id) && awake.undoFeedback(id));
    handle("briefs:touched", (id) => {
      if (isBriefId(id)) awake.touched(id);
    });
    handle("rules:set", (rule) => {
      if (!isPlainObject(rule) || typeof rule.value !== "string" || typeof rule.name !== "string") return false;
      return changed(awake.setRule({ effect: rule.effect, kind: rule.kind, value: rule.value, name: rule.name }));
    });
    handle("rules:remove", (id) => changed(isRowId(id) && awake.removeRule(id)));
    handle("importance:relearn", () => changed(awake.relearn()));
    // Talk it through in a chat that knows the brief.
    handle("briefs:discuss", (id) => {
      if (!isBriefId(id)) return { ok: false, error: "Invalid request" };
      const brief = awake.briefs.get(id);
      if (!brief) return { ok: false, error: "That brief is gone." };
      awake.touched(id);
      const result = brief.source === "digest"
        ? brain.send({ text: "Go through my morning brief with me: what should I do first?", briefId: id })
        : brain.send({ text: `Help me with this: ${brief.title}`, briefId: id });
      if (result.ok) app.showMain({ chatId: result.chatId });
      return result;
    });
    handle("awake:state", () => awake.state());
    handle("awake:check-now", () => {
      void awake.checkNow();
      return true;
    });
    handle("awake:pause-alerts", (ms) => {
      awake.pauseAlerts(Number.isFinite(ms) ? Math.max(0, Math.min(ms, 24 * 60 * 60 * 1000)) : 0);
      return true;
    });
  }

  handle("directory:clear", () => {
    memory.directory.clear();
    memory.changed();
    return true;
  });

  // Setup text for the user to paste elsewhere (a Slack app manifest).
  handle("clipboard:write", (text) => {
    if (typeof text === "string" && text.length <= 20_000) writeClipboard(text);
  });

  handle("window:open-main", (route) => {
    if (!isPlainObject(route)) return app.showMain({});
    const page = ["chats", "settings", "foryou", "memory", "notes", "skills"].includes(route.page) ? route.page : undefined;
    const chatId = isId(route.chatId) ? route.chatId : undefined;
    const briefId = isBriefId(route.briefId) ? route.briefId : undefined;
    return app.showMain({ page, chatId, briefId });
  });
  handle("panel:hide", () => app.hidePanel());
  handle("shell:open-external", (url) => {
    if (typeof url === "string" && /^https:\/\//i.test(url)) app.openExternal(url);
  });

  log("IPC ready");
}

module.exports = { registerIpc };
