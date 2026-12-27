// The Mac app's main process: tray, hotkey and windows around the assistant (core.js).

const path = require("node:path");
const fs = require("node:fs");
const {
  app,
  clipboard,
  Menu,
  Notification,
  Tray,
  globalShortcut,
  ipcMain,
  nativeImage,
  powerMonitor,
  safeStorage,
  session,
  shell,
} = require("electron");

const { createAssistant } = require("./core");
const { registerMcpIpc } = require("./mcp/mcpIpc");
const { registerIpc } = require("./ipc");
const { createPanelWindow, createMainWindow, placePanel } = require("./windows");

const ASSETS = path.join(__dirname, "..", "..", "assets");

// Its own data folder, whatever the product is called. The name predates the move to
// typed chat and stays, so saved keys, sign-ins and chats carry over. ASSISTANT_DATA_DIR
// points a test run at a throwaway folder instead.
app.setPath("userData", process.env.ASSISTANT_DATA_DIR || path.join(app.getPath("appData"), "voice-assistant"));
const dataDir = app.getPath("userData");

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(start);
}

let panel = null;
let mainWindow = null;
let tray = null;
let quitting = false;
let hotkeyState = { ok: false, error: null };
let updateTray = () => {};

// A plain log file in the data folder. Never given secrets, tokens or message text.
const logFile = path.join(dataDir, "logs", "main.log");
function log(message, meta) {
  const line = `${new Date().toISOString()} ${message}${meta ? ` ${JSON.stringify(meta)}` : ""}\n`;
  if (process.env.ASSISTANT_DEV_URL) process.stdout.write(line);
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    fs.appendFileSync(logFile, line, { mode: 0o600 });
  } catch {
    // Logging never stops the app.
  }
}

function broadcast(channel, payload) {
  for (const win of [panel, mainWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

function start() {
  if (process.platform === "darwin") app.dock?.hide();

  const notifications = new Set();
  const assistant = createAssistant({
    dataDir,
    encrypt: (text) => safeStorage.encryptString(text),
    decrypt: (blob) => safeStorage.decryptString(blob),
    broadcast,
    notify: ({ title, body, briefId }) => {
      if (!Notification.isSupported()) return;
      const note = new Notification({ title, body, silent: false });
      notifications.add(note);
      note.on("click", () => showMain({ page: "foryou", ...(briefId ? { briefId } : {}) }));
      note.on("close", () => notifications.delete(note));
      note.show();
      // Kept only while macOS may still deliver its click.
      setTimeout(() => notifications.delete(note), 60 * 60 * 1000).unref?.();
    },
    copy: (text) => clipboard.writeText(text),
    open: (url) => void shell.openExternal(url),
    onAwakeState: (state) => updateTray(state),
    log,
  });
  const { settings, appKeys, awake, toolManager } = assistant;

  // The windows need no browser permissions (camera, microphone, location…).
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);

  panel = createPanelWindow();
  mainWindow = createMainWindow();
  const ownContents = () => [panel, mainWindow].filter((w) => w && !w.isDestroyed()).map((w) => w.webContents);
  const isTrustedSender = (event) => ownContents().includes(event.sender);

  mainWindow.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    mainWindow.hide();
  });
  mainWindow.on("hide", () => {
    if (process.platform === "darwin") app.dock?.hide();
  });

  const showMain = (route = {}) => {
    if (process.platform === "darwin") void app.dock?.show();
    mainWindow.show();
    mainWindow.focus();
    if (route.page || route.chatId) mainWindow.webContents.send("main:navigate", route);
  };
  const hidePanel = () => {
    if (!panel.isDestroyed()) panel.hide();
  };
  const showPanel = () => {
    if (!panel.isVisible()) placePanel(panel);
    panel.show();
    panel.focus();
  };

  // The hotkey opens the panel, ready to type; pressed while it's in front, it hides it.
  const onHotkey = () => {
    if (panel.isVisible() && panel.isFocused()) {
      hidePanel();
      return;
    }
    const wasVisible = panel.isVisible();
    showPanel();
    panel.webContents.send("panel:shown", { opened: !wasVisible });
  };
  const registerHotkey = (accelerator) => {
    globalShortcut.unregisterAll();
    try {
      const ok = globalShortcut.register(accelerator, onHotkey);
      hotkeyState = ok ? { ok: true, error: null } : { ok: false, error: "Another app is using this shortcut." };
    } catch {
      hotkeyState = { ok: false, error: "This shortcut isn't valid." };
    }
    if (!hotkeyState.ok) log("Hotkey not registered", { accelerator, error: hotkeyState.error });
    return hotkeyState.ok;
  };
  registerHotkey(settings.get().hotkey);

  const appApi = {
    state: () => ({
      settings: settings.get(),
      apiKeySource: assistant.apiKeySource(),
      hotkey: hotkeyState,
      version: app.getVersion(),
      dataDir,
    }),
    apiKey: assistant.apiKey,
    updateSettings: (patch) => {
      const before = settings.get();
      const next = settings.update(patch);
      if (next.hotkey !== before.hotkey && !registerHotkey(next.hotkey)) {
        settings.update({ hotkey: before.hotkey });
        registerHotkey(before.hotkey);
        throw new Error(`Couldn't use ${next.hotkey}: ${hotkeyState.error ?? "it's taken"}`);
      }
      if (next.launchAtLogin !== before.launchAtLogin) {
        app.setLoginItemSettings({ openAtLogin: next.launchAtLogin });
      }
      broadcast("settings:changed", appApi.state());
      assistant.settingsChanged(before, next);
      return settings.get();
    },
    showMain,
    hidePanel,
    openExternal: (url) => void shell.openExternal(url),
  };

  registerIpc({
    ipcMain,
    isTrustedSender,
    app: appApi,
    appKeys,
    secrets: assistant.secrets,
    brain: assistant.brain,
    cards: assistant.cards,
    store: assistant.store,
    memory: assistant.memoryApi,
    toolManager,
    awake,
    skills: assistant.skills,
    // Deleted notes and skills go to the Trash, where the user can get them back.
    trash: (file) => shell.trashItem(file),
    reveal: (file) => shell.showItemInFolder(file),
    writeClipboard: (text) => clipboard.writeText(text),
    log,
  });
  // The tool-server channels answer only the app's own windows too.
  const guardedIpc = {
    handle: (channel, handler) =>
      ipcMain.handle(channel, (event, ...args) => {
        if (!isTrustedSender(event)) throw new Error("Not allowed");
        return handler(event, ...args);
      }),
  };
  registerMcpIpc({ ipcMain: guardedIpc, manager: toolManager, shell, log });

  const icon = nativeImage.createFromPath(path.join(ASSETS, "trayTemplate.png"));
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip("Assistant");
  const trayMenu = () => {
    const state = awake.state();
    const paused = state.alertsPausedUntil;
    return Menu.buildFromTemplate([
      { label: state.openCount ? `For you (${state.openCount})` : "For you", click: () => showMain({ page: "foryou" }) },
      { label: "Ask…", accelerator: settings.get().hotkey, registerAccelerator: false, click: onHotkey },
      { type: "separator" },
      { label: state.checking ? "Checking…" : "Check now", enabled: !state.checking, click: () => void awake.checkNow() },
      paused
        ? { label: "Resume alerts", click: () => awake.pauseAlerts(0) }
        : { label: "Pause alerts for 1 hour", click: () => awake.pauseAlerts(60 * 60 * 1000) },
      { type: "separator" },
      { label: "Open Assistant", click: () => showMain() },
      { label: "Settings", click: () => showMain({ page: "settings" }) },
      { type: "separator" },
      { label: "Quit", role: "quit" },
    ]);
  };
  tray.on("click", () => tray.popUpContextMenu(trayMenu()));
  tray.on("right-click", () => tray.popUpContextMenu(trayMenu()));

  // The count of what needs the user, next to the menu-bar icon.
  updateTray = (state) => {
    if (!tray || tray.isDestroyed()) return;
    tray.setTitle(state?.openCount ? String(state.openCount) : "");
    tray.setToolTip(state?.openCount ? `Assistant: ${state.openCount} need${state.openCount === 1 ? "s" : ""} you` : "Assistant");
  };
  updateTray(awake.state());

  // Catch up when the Mac wakes or is unlocked.
  powerMonitor.on("resume", () => awake.onResume());
  powerMonitor.on("unlock-screen", () => awake.onResume());
  assistant.start();

  app.on("second-instance", () => showMain());
  app.on("activate", () => showMain());
  app.on("before-quit", () => {
    quitting = true;
  });
  app.on("will-quit", () => {
    globalShortcut.unregisterAll();
    assistant.stop();
  });
  // A tray app: closing windows doesn't quit.
  app.on("window-all-closed", () => {});

  log("Started", { version: app.getVersion(), hotkey: settings.get().hotkey, hotkeyOk: hotkeyState.ok });
  if (!hotkeyState.ok || process.env.ASSISTANT_DEV_URL) mainWindow.once("ready-to-show", () => showMain());
}

