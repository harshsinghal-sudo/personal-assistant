// One person's assistant: their settings, keys, database, memory, tool servers, chat and
// awake mode, wired together. It knows nothing about where it runs. The Mac app
// (main.js) and the server (src/server/) each give it a data folder, a way to encrypt,
// and what to do when it has something to show, copy, open or notify about.

const path = require("node:path");

const { SettingsStore } = require("./settings");
const { SecretStore } = require("./secrets");
const { ChatStore } = require("./store");
const { ProfileStore, profileFromSlack } = require("./memory/profile");
const { Memory } = require("./memory/memory");
const { createEmbedder } = require("./memory/embeddings");
const { DirectoryStore } = require("./memory/directory");
const { suggestWorkArea } = require("./memory/suggest");
const { CardBroker } = require("./brain/cards");
const { Brain } = require("./brain/brain");
const { createOpenRouterModel, describeModelError } = require("./brain/model");
const { ContextBuilder } = require("./brain/context");
const { createToolManager } = require("./mcp/setup");
const { Awake } = require("./awake/awake");
const { SkillStore } = require("./skills/skillStore");
const { Notebook } = require("./skills/notebook");
const { Skills } = require("./skills/skills");

/** Turning one of these on checks at once. */
const AWAKE_SWITCHES = ["awake", "watchSlack", "watchGmail", "watchCalendar"];

/**
 * @param {{
 *   dataDir: string,
 *   encrypt: (text: string) => Buffer,
 *   decrypt: (blob: Buffer) => string,
 *   broadcast: (channel: string, payload: unknown) => void,   to every open window or browser
 *   notify: (alert: { title: string, body: string, briefId?: number }) => void,
 *   copy: (text: string) => void,
 *   open: (url: string) => void,                              https links only
 *   onAwakeState?: (state: object) => void,
 *   log: (message: string, meta?: object) => void,
 *   signIn?: { redirectUri: string, runFlow: Function, sharedApps: object } | null,
 *     how tool servers sign in when it isn't the Mac app (mcp/setup.js)
 * }} options
 */
function createAssistant({ dataDir, encrypt, decrypt, broadcast, notify, copy, open, onAwakeState = () => {}, log, signIn = null }) {
  const settings = new SettingsStore(path.join(dataDir, "settings.json"));
  const secrets = new SecretStore({ file: path.join(dataDir, "secrets.json"), encrypt, decrypt });
  // The OpenRouter key lives apart from the tool-server secrets, so no mcp.json
  // entry can hand it to a tool server.
  const appKeys = new SecretStore({ file: path.join(dataDir, "app-keys.json"), encrypt, decrypt });
  const store = new ChatStore(path.join(dataDir, "assistant.db"));
  // What the assistant knows about the user lives in the same database (PRD, Context and
  // Phase 3 → Memory).
  const profile = new ProfileStore(store.db);
  const directory = new DirectoryStore(store.db);

  const toolManager = createToolManager({
    dataDir,
    secrets,
    encrypt,
    decrypt,
    log,
    // Settings → Awake → Send Slack replies asks Slack for chat:write.
    presetOptions: () => ({ slackSend: settings.get().slackSend }),
    signIn,
  });
  let brain = null;
  const cards = new CardBroker({ onChange: (card) => brain?.onCardChange(card) });

  const apiKey = () => appKeys.get("openrouter") ?? process.env.OPENROUTER_API_KEY ?? null;
  const apiKeySource = () =>
    appKeys.has("openrouter") ? "saved" : process.env.OPENROUTER_API_KEY ? "environment" : null;

  const getModel = () => {
    const { model, privateProvidersOnly } = settings.get();
    return createOpenRouterModel({ apiKey: apiKey(), model, privateOnly: privateProvidersOnly });
  };
  const systemTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const timeZone = () => profile.get()?.you?.timeZone || systemTimeZone;
  const memory = new Memory({
    db: store.db,
    embedder: createEmbedder({ getKey: apiKey, privateOnly: () => settings.get().privateProvidersOnly }),
    getModel,
    getSettings: () => settings.get(),
    timeZone,
    log,
  });
  // Awake mode (PRD Phases 2 and 3): watches Slack, Gmail and Calendar, and shows what
  // matters.
  const awake = new Awake({
    db: store.db,
    manager: toolManager,
    getModel,
    getSettings: () => settings.get(),
    profile,
    memory,
    notify,
    onChange: (state) => {
      broadcast("awake:state", state);
      broadcast("briefs:changed", {});
      onAwakeState(state);
    },
    onToolResult: (result) => brain?._learnFrom(result),
    copy,
    open: (url) => {
      if (/^https:\/\//i.test(url)) open(url);
    },
    log,
    timeZone,
  });

  // Skills (skills/ and prompts/ in the repo) and the notes they save, both plain Markdown files.
  const skills = new Skills({
    store: new SkillStore({ dataDir, log }),
    notebook: new Notebook({ dir: path.join(dataDir, "notes"), timeZone }),
    getModel,
    changed: () => broadcast("skills:changed", {}),
    timeZone,
    log,
  });

  brain = new Brain({
    store,
    cards,
    getModel,
    getToolManager: () => toolManager,
    broadcast,
    notes: memory.notes,
    memory,
    directory,
    awake,
    skills,
    context: new ContextBuilder({ store, profile, notes: memory.notes, memory, directory, log }),
    log,
  });

  // Settings → About me, and the Memory page.
  const memoryApi = {
    profile,
    notes: memory.notes,
    all: memory,
    directory,
    changed: () => broadcast("memory:changed", {}),
    /** Name, user id, title and time zone from the signed-in Slack account's own profile. */
    async fillFromSlack() {
      const list = await toolManager.listTools({ waitMs: 8_000 });
      const reader = list.tools.find((t) => t.tool === "slack_read_user_profile" && (t.preset === "slack" || /^slack/i.test(t.server)));
      if (!reader) return { ok: false, error: "Sign in to Slack in Tool servers first." };
      const result = await toolManager.callTool({ name: reader.name, args: { response_format: "detailed" }, maxChars: 4_000 });
      if (!result?.ok || result.isError) return { ok: false, error: "Slack didn't return your profile. Try again." };
      const you = profileFromSlack(result.text);
      if (!you.name && !you.slackUserId) return { ok: false, error: "Couldn't read your Slack profile." };
      return { ok: true, you };
    },
    async suggestArea({ name, description }) {
      try {
        const model = await getModel();
        const suggestion = await suggestWorkArea({
          model,
          name,
          description,
          about: profile.summary(),
          abortSignal: AbortSignal.timeout(30_000),
        });
        return { ok: true, ...suggestion };
      } catch (error) {
        log("Work area suggestion failed", { error: String(error?.message ?? error).slice(0, 200) });
        return { ok: false, error: error?.code === "NO_KEY" ? error.message : describeModelError(error) };
      }
    },
  };

  /** What a settings change sets off, whoever saved it. */
  const settingsChanged = (before, next) => {
    // Turning watching (or a source) on checks at once.
    if (AWAKE_SWITCHES.some((key) => next[key] && !before[key])) void awake.checkNow();
    else broadcast("awake:state", awake.state());
    // How many it shows at once changed: the page is laid out again.
    if (next.attentionMax !== before.attentionMax) broadcast("briefs:changed", {});
  };

  return {
    settings,
    secrets,
    appKeys,
    store,
    toolManager,
    cards,
    brain,
    awake,
    skills,
    memoryApi,
    apiKey,
    apiKeySource,
    settingsChanged,
    /** Starts watching, and catches memory up. Nothing waits for it. */
    start() {
      toolManager.warmUp();
      awake.start();
      // Old chats join memory, and what has no vector yet gets one.
      memory.wakeUp().catch((error) => log("Memory: waking up failed", { error: String(error?.message ?? error).slice(0, 200) }));
    },
    stop() {
      awake.stop();
      toolManager.stopAll();
      store.close();
    },
  };
}

module.exports = { createAssistant };
