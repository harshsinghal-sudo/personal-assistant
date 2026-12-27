// The two windows: the quick panel, a small always-on-top window at the
// bottom center of the screen the pointer is on, and the main window.

const path = require("node:path");
const { BrowserWindow, screen, shell } = require("electron");

const PANEL_SIZE = { width: 600, height: 480 };
const PANEL_BOTTOM_MARGIN = 28;
const PRELOAD = path.join(__dirname, "..", "preload", "preload.cjs");
const RENDERER_FILE = path.join(__dirname, "..", "..", "dist", "renderer", "index.html");

const webPreferences = {
  preload: PRELOAD,
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  spellcheck: false,
};

function load(win, view) {
  const devUrl = process.env.ASSISTANT_DEV_URL;
  if (devUrl) return win.loadURL(`${devUrl}#${view}`);
  return win.loadFile(RENDERER_FILE, { hash: view });
}

const isWebLink = (url) => /^https?:\/\//i.test(url);

/** Links open in the browser; the app's own pages never navigate away. */
function harden(win) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebLink(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    event.preventDefault();
    if (isWebLink(url)) void shell.openExternal(url);
  });
}

function createPanelWindow() {
  const win = new BrowserWindow({
    ...PANEL_SIZE,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    webPreferences: { ...webPreferences, backgroundThrottling: false },
  });
  win.setAlwaysOnTop(true, "floating");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  harden(win);
  void load(win, "panel");
  return win;
}

/** Bottom center of the display the pointer is on. */
function placePanel(win) {
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  win.setBounds({
    x: Math.round(workArea.x + (workArea.width - PANEL_SIZE.width) / 2),
    y: Math.round(workArea.y + workArea.height - PANEL_SIZE.height - PANEL_BOTTOM_MARGIN),
    ...PANEL_SIZE,
  });
}

function createMainWindow() {
  const win = new BrowserWindow({
    width: 1040,
    height: 720,
    minWidth: 760,
    minHeight: 520,
    show: false,
    title: "Assistant",
    titleBarStyle: "hiddenInset",
    backgroundColor: "#121214",
    webPreferences,
  });
  harden(win);
  void load(win, "main");
  return win;
}

module.exports = { createPanelWindow, createMainWindow, placePanel };
