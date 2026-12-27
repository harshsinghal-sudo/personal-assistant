// The only bridge between the windows and the main process: named calls and the
// events the windows listen to. Nothing else from Node or Electron is exposed.

const { contextBridge, ipcRenderer } = require("electron");

const EVENTS = new Set([
  "turn:update",
  "chats:changed",
  "panel:shown",
  "main:navigate",
  "settings:changed",
  "memory:changed",
  "skills:changed",
  "briefs:changed",
  "awake:state",
  "resync", // only the web app sends it (src/renderer/lib/webApi.ts)
]);

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld("api", {
  appState: invoke("app:state"),
  updateSettings: invoke("settings:update"),

  setApiKey: invoke("apikey:set"),
  clearApiKey: invoke("apikey:clear"),
  testApiKey: invoke("apikey:test"),

  listSecrets: invoke("secrets:list"),
  setSecret: invoke("secrets:set"),
  removeSecret: invoke("secrets:remove"),

  sendTurn: invoke("turn:send"),
  stopTurn: invoke("turn:stop"),
  liveTurns: invoke("turn:live"),
  answerCard: invoke("card:answer"),

  listChats: invoke("chats:list"),
  getChat: invoke("chats:get"),
  deleteChat: invoke("chats:delete"),

  getProfile: invoke("profile:get"),
  saveProfile: invoke("profile:save"),
  fillProfileFromSlack: invoke("profile:fill-from-slack"),
  suggestWorkArea: invoke("profile:suggest-area"),
  addNote: invoke("notes:add"),
  removeNote: invoke("notes:remove"),
  setNoteArea: invoke("notes:area"),
  undoNote: invoke("notes:undo"),
  memoryOverview: invoke("memory:overview"),
  searchMemory: invoke("memory:search"),
  removeMoment: invoke("memory:remove-moment"),
  forgetMemory: invoke("memory:forget"),
  clearDirectory: invoke("directory:clear"),

  addToPlate: invoke("plate:add"),
  updatePlate: invoke("plate:update"),
  donePlate: invoke("plate:done"),
  dropPlate: invoke("plate:drop"),
  reopenPlate: invoke("plate:reopen"),

  listBriefs: invoke("briefs:list"),
  goBrief: invoke("briefs:go"),
  snoozeBrief: invoke("briefs:snooze"),
  doneBrief: invoke("briefs:done"),
  dismissBrief: invoke("briefs:dismiss"),
  promoteBrief: invoke("briefs:promote"),
  undoFeedback: invoke("briefs:undo-feedback"),
  touchedBrief: invoke("briefs:touched"),
  setRule: invoke("rules:set"),
  removeRule: invoke("rules:remove"),
  relearnImportance: invoke("importance:relearn"),
  discussBrief: invoke("briefs:discuss"),
  awakeState: invoke("awake:state"),
  awakeCheckNow: invoke("awake:check-now"),
  awakePauseAlerts: invoke("awake:pause-alerts"),

  listNotebook: invoke("notebook:list"),
  removeNotebookNote: invoke("notebook:remove"),
  revealNotebookNote: invoke("notebook:reveal"),
  listSkills: invoke("skills:list"),
  saveSkill: invoke("skills:save"),
  removeSkill: invoke("skills:remove"),
  savePlanner: invoke("skills:save-planner"),
  restorePlanner: invoke("skills:restore-planner"),

  copyText: invoke("clipboard:write"),

  openMain: invoke("window:open-main"),
  hidePanel: invoke("panel:hide"),
  openExternal: invoke("shell:open-external"),

  mcpStatus: invoke("mcp-status"),
  mcpReload: invoke("mcp-reload"),
  mcpAccounts: invoke("mcp-accounts"),
  mcpSetClient: invoke("mcp-set-client"),
  mcpSignIn: invoke("mcp-sign-in"),
  mcpCancelSignIn: invoke("mcp-cancel-sign-in"),
  mcpSignOut: invoke("mcp-sign-out"),
  mcpOpenConfig: invoke("mcp-open-config"),

  on(channel, listener) {
    if (!EVENTS.has(channel)) throw new Error(`Unknown event: ${channel}`);
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
});
