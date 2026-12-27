// What the screens can ask of the assistant, as window.api: from the preload script in the
// Mac app (src/preload/preload.cjs), over the web in a browser (webApi.ts).

export type TurnStatus = "running" | "done" | "stopped" | "error";

export type ApprovalCard = {
  id: string;
  turnId: string;
  callId?: string;
  kind: "approval";
  server: string;
  tool: string;
  args: Record<string, unknown>;
  /** In words, with the text to approve, instead of the raw arguments. */
  title?: string;
  preview?: string;
  state: "pending" | "approved" | "denied" | "cancelled";
};

export type QuestionCard = {
  id: string;
  turnId: string;
  callId?: string;
  kind: "question";
  question: string;
  options: string[];
  state: "pending" | "answered" | "cancelled";
  answer?: string;
};

export type Card = ApprovalCard | QuestionCard;

export type ToolState = "running" | "done" | "failed" | "declined";

/** What the assistant kept, moved, closed or forgot in a reply, so it can be undone there. */
export interface NoteChange {
  action: "remembered" | "forgot" | "kept" | "tracked" | "moved" | "closed";
  id: number;
  text: string;
  /** For something moved: when it was due before. */
  from?: number | null;
}

/** A note a skill saved: Undo moves its file to the Trash. */
export interface SavedNote {
  action: "saved-note";
  file: string;
  text: string;
}

/** One of the user's notes (src/main/skills/notebook.js). */
export interface NotebookNote {
  id: string;
  title: string;
  created: string;
  tags: string[];
  body: string;
}

/** A skill file (src/main/skills/skillStore.js). changed: the user's copy of a built-in one. */
export interface Skill {
  name: string;
  description: string;
  effect: "none" | "note" | "skill";
  origin: "built-in" | "changed" | "own";
  text: string;
}

export type TurnPart =
  | { type: "text"; text: string }
  | { type: "tool"; id: string; label: string; state: ToolState; note?: NoteChange | SavedNote }
  | { type: "card"; card: Card };

export interface LiveTurn {
  id: string;
  chatId: string;
  status: TurnStatus;
  user: { text: string };
  parts: TurnPart[];
  error: string | null;
  saved: { userMessageId: number; assistantMessageId: number } | null;
  startedAt: number;
  endedAt: number | null;
}

export interface ChatMessage {
  id: number;
  role: "user" | "assistant";
  text: string;
  /** late: what memory kept once the reply was done. Shown under it. */
  steps: { label: string; state: ToolState; note?: NoteChange | SavedNote; late?: boolean }[];
  status: "done" | "stopped" | "error";
  createdAt: number;
}

export interface Chat {
  id: string;
  title: string;
  updatedAt: number;
  messages: ChatMessage[];
}

export interface ChatSummary {
  id: string;
  title: string;
  updatedAt: number;
  preview: string;
}

export interface Settings {
  hotkey: string;
  model: string;
  privateProvidersOnly: boolean;
  launchAtLogin: boolean;
  awake: boolean;
  awakeEveryMinutes: number;
  watchSlack: boolean;
  watchGmail: boolean;
  watchCalendar: boolean;
  /** "HH:MM" on work days, or "off". */
  morningBrief: string;
  notify: boolean;
  slackSend: boolean;
  /** Cards shown at once under What matters now. */
  attentionMax: number;
  /** Notifications a day for what can't wait. */
  interruptsPerDay: number;
  learnFromChats: boolean;
  trackPromises: boolean;
}

export type BriefSource = "slack" | "gmail" | "calendar" | "followup" | "reminder" | "plate" | "digest";
export type Urgency = "now" | "today" | "later" | "fyi";

/** What Go does (src/main/awake/act.js). The target is fixed by the app, not the model. */
export interface Proposal {
  kind: "reply" | "email_draft" | "open";
  label: string | null;
  text: string;
  url: string | null;
  settles: boolean;
  expectReply: boolean;
  /** A decision's ready answers, to pick from. */
  options?: { label: string; text: string }[];
}

/** One item in For you (src/main/awake/briefs.js). */
export interface Brief {
  id: number;
  key: string;
  source: BriefSource;
  status: "preparing" | "open" | "snoozed" | "done" | "dismissed" | "skipped";
  urgency: Urgency | null;
  title: string;
  summary: string;
  why: string;
  who: string | null;
  place: string | null;
  link: string | null;
  ref: Record<string, unknown> | null;
  proposal: Proposal | null;
  eventAt: number | null;
  snoozeUntil: number | null;
  outcome: string | null;
  /** now: it interrupted. needs: it matters. wait: it can wait. */
  lane: "now" | "needs" | "wait" | null;
  score: number | null;
  /** Why it ranks where it does, in a few words each. */
  reasons: string[];
  expiresAt: number | null;
  preparedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** Something the user is carrying (src/main/memory/matters.js). */
export interface Matter {
  id: number;
  kind: "promise" | "waiting" | "todo";
  what: string;
  who: string | null;
  area: Area;
  dueAt: number | null;
  status: "open" | "done" | "dropped";
  source: "slack" | "chat" | "added";
  link: string | null;
  outcome: string | null;
  createdAt: number;
  closedAt: number | null;
}

/** The For you page (src/main/awake/shelf.js). */
export interface ForYou {
  digest: Brief | null;
  /** What matters now: the short list. */
  top: Brief[];
  /** Matters too, but the list is full. */
  next: Brief[];
  waiting: Brief[];
  later: Brief[];
  done: Brief[];
  plate: Matter[];
}

/** Whom or what a rule is about. */
export interface RuleTarget {
  kind: "person" | "place";
  value: string;
  name: string;
}

export interface Rule extends RuleTarget {
  id: number;
  effect: "show" | "hide";
  createdAt: number;
}

/** effect: it moved the ranking, took the thing off the plate, or only put the card away. */
export type RankingAnswer = { ok: boolean; effect: "learned" | "plate" | "away"; offer: RuleTarget[] };

export interface AwakeSourceState {
  status: string;
  error: string | null;
  lastOk?: number;
  note?: string | null;
}

export interface AwakeState {
  enabled: boolean;
  checking: boolean;
  lastCheck: number | null;
  nextCheck: number | null;
  alertsPausedUntil: number | null;
  sources: Partial<Record<"slack" | "gmail" | "calendar", AwakeSourceState>>;
  modelError: string | null;
  openCount: number;
  slackSend: { wanted: boolean; granted: boolean | null };
}

export type GoResult = { ok: true; outcome: string; mode: string; link?: string | null } | { ok: false; error: string };

export type Route = { page?: "chats" | "settings" | "foryou" | "memory" | "notes" | "skills"; chatId?: string; briefId?: number };

export interface AppState {
  settings: Settings;
  apiKeySource: "saved" | "environment" | null;
  hotkey: { ok: boolean; error: string | null };
  version: string;
  dataDir: string;
}

export type McpServerState = "idle" | "starting" | "ready" | "needs_sign_in" | "error";

export interface McpServerStatus {
  name: string;
  title?: string;
  transport?: "stdio" | "http";
  status: McpServerState;
  error: string | null;
  toolCount: number;
  offeredCount: number;
}

export interface McpStatus {
  configPath?: string;
  configErrors: string[];
  servers: McpServerStatus[];
}

export interface McpAccount {
  name: string;
  title: string;
  /** "google" is the one row Gmail, Calendar and Drive share. */
  preset: "slack" | "gmail" | "google-calendar" | "google-drive" | "google" | null;
  url: string;
  hasClient: boolean;
  clientFromConfig: boolean;
  /** It signs in with the app that comes with the repo, not one of the user's own. */
  sharedApp: boolean;
  /** An app comes with the repo for this one, in use or not. */
  hasSharedApp: boolean;
  hasClientSecret: boolean;
  scopes: string[];
  selfRegister: boolean;
  /** service: which of a shared sign-in's servers the tool is from (Gmail). */
  tools: { name: string; offered: boolean; readOnly: boolean; service?: string }[];
  /** The servers behind a shared sign-in, each with its own state. */
  services?: { name: string; title: string; status: McpServerState; error: string | null }[];
  needsClientSecret: boolean;
  redirectUri: string | null;
  signedIn: boolean;
  signingIn: boolean;
  status: McpServerState;
  error: string | null;
  fixUrl: string | null;
  toolCount: number;
  offeredCount: number;
}

export interface WorkArea {
  name: string;
  description: string;
  terms: string[];
}

export interface KeyPerson {
  name: string;
  note: string;
  slackId?: string;
}

/** About me (src/main/memory/profile.js). */
export interface Profile {
  you: { name: string; slackUserId: string; title: string; timeZone: string };
  workAreas: WorkArea[];
  keyPeople: KeyPerson[];
  priorityChannels: string[];
  mutedChannels: string[];
  writing: { signOff: string; tone: string; samples: string[] };
  notes: string;
}

/** Personal things never go into a message written to someone else. */
export type Area = "work" | "personal";

/** A fact the assistant keeps (src/main/memory/notes.js). */
export interface Note {
  id: number;
  text: string;
  kind: string;
  area: Area;
  source: "said" | "added" | "suggested" | "learned";
  chatId: string | null;
  expiresAt: number | null;
  createdAt: number;
}

/** Something that happened and was worth keeping (src/main/memory/episodes.js). */
export interface Moment {
  id: number;
  text: string;
  area: Area;
  at: number;
  link: string | null;
}

export interface Habit {
  id: string;
  name: string;
  asked: number;
  answered: number;
}

/** What it has learned about what matters (src/main/importance/importance.js). */
export interface Learned {
  people: { often: Habit[]; rarely: Habit[] };
  places: { often: Habit[]; rarely: Habit[] };
  /** How much of what reaches them they answer: it sets how strict the list is. */
  usual: { rate: number; asked: number };
  rules: Rule[];
  /** The last two weeks. */
  record: { shown: number; acted: number; held: number; missed: number };
  corrections: number;
  history: { status: "done" | "failed"; people: number; messages: number; at: number } | null;
  learning: boolean;
}

export interface MemoryOverview {
  facts: Note[];
  moments: Moment[];
  stats: { facts: number; chats: number; moments: number; carrying: number };
  learned: Learned | null;
  directory: { people: number; channels: number };
}

export interface MemoryHit {
  what: string;
  /** The user's local day, "2026-12-25". */
  when: string;
  text: string;
  status?: string;
  private?: boolean;
  /** Nothing was clearly about it; this is the nearest there is. */
  loose?: boolean;
  link?: string;
}

type Failure = { ok: false; error: string };

export type SendResult =
  | { ok: true; chatId: string; turnId: string }
  | { ok: false; code: string; message?: string };

type Result = { ok: true } | { ok: false; error?: string; code?: string; providerError?: string };

export interface Api {
  appState(): Promise<AppState>;
  updateSettings(patch: Partial<Settings>): Promise<{ ok: true; settings: Settings } | { ok: false; error: string }>;
  setApiKey(value: string): Promise<Result>;
  clearApiKey(): Promise<Result>;
  testApiKey(): Promise<Result>;
  listSecrets(): Promise<string[]>;
  setSecret(request: { name: string; value: string }): Promise<Result>;
  removeSecret(name: string): Promise<Result>;
  sendTurn(request: { chatId: string | null; text: string }): Promise<SendResult>;
  stopTurn(turnId: string): Promise<boolean>;
  liveTurns(): Promise<LiveTurn[]>;
  answerCard(request: { cardId: string; response: Record<string, string> }): Promise<boolean>;
  listChats(): Promise<ChatSummary[]>;
  getChat(id: string): Promise<Chat | null>;
  deleteChat(id: string): Promise<boolean>;
  getProfile(): Promise<Profile>;
  saveProfile(profile: Profile): Promise<{ ok: true; profile: Profile } | Failure>;
  fillProfileFromSlack(): Promise<{ ok: true; you: Profile["you"] } | Failure>;
  suggestWorkArea(request: { name: string; description?: string }): Promise<{ ok: true; description: string; terms: string[] } | Failure>;
  addNote(request: { text: string; area: Area }): Promise<{ ok: true; note: Note } | Failure>;
  removeNote(id: number): Promise<boolean>;
  setNoteArea(request: { id: number; area: Area }): Promise<boolean>;
  undoNote(request: NoteChange | SavedNote): Promise<{ ok: boolean; error?: string }>;
  memoryOverview(): Promise<MemoryOverview>;
  searchMemory(text: string): Promise<MemoryHit[]>;
  removeMoment(id: number): Promise<boolean>;
  forgetMemory(what: "facts" | "past" | "everything"): Promise<boolean>;
  clearDirectory(): Promise<boolean>;
  addToPlate(request: { what: string; kind?: Matter["kind"]; who?: string; area?: Area; dueAt?: number | null }): Promise<{ ok: true; id: number } | Failure>;
  updatePlate(request: { id: number; what?: string; dueAt?: number | null }): Promise<boolean>;
  donePlate(id: number): Promise<boolean>;
  dropPlate(id: number): Promise<boolean>;
  reopenPlate(id: number): Promise<boolean>;
  listBriefs(): Promise<ForYou>;
  goBrief(request: { id: number; text?: string }): Promise<GoResult>;
  snoozeBrief(request: { id: number; until: number }): Promise<{ ok: boolean; error?: string }>;
  doneBrief(id: number): Promise<boolean>;
  /** "Not important". offer: what they could see less of from now on. */
  dismissBrief(id: number): Promise<RankingAnswer>;
  /** "This matters". */
  promoteBrief(id: number): Promise<RankingAnswer>;
  /** Takes back the last of those two, and what was learned from it. */
  undoFeedback(id: number): Promise<boolean>;
  /** The user opened it: a sign that it mattered. */
  touchedBrief(id: number): Promise<void>;
  setRule(rule: RuleTarget & { effect: Rule["effect"] }): Promise<boolean>;
  removeRule(id: number): Promise<boolean>;
  relearnImportance(): Promise<boolean>;
  discussBrief(id: number): Promise<SendResult | { ok: false; error: string }>;
  awakeState(): Promise<AwakeState>;
  awakeCheckNow(): Promise<boolean>;
  awakePauseAlerts(ms: number): Promise<boolean>;
  listNotebook(): Promise<NotebookNote[]>;
  removeNotebookNote(id: string): Promise<boolean>;
  revealNotebookNote(id: string): Promise<boolean>;
  listSkills(): Promise<{ skills: Skill[]; planner: { text: string; changed: boolean } }>;
  /** name: the skill being changed; without it, a new one. */
  saveSkill(request: { text: string; name?: string }): Promise<{ ok: true } | Failure>;
  removeSkill(name: string): Promise<boolean>;
  savePlanner(text: string): Promise<{ ok: true } | Failure>;
  restorePlanner(): Promise<boolean>;
  copyText(text: string): Promise<void>;
  openMain(route?: Route): Promise<void>;
  hidePanel(): Promise<void>;
  openExternal(url: string): Promise<void>;
  mcpStatus(): Promise<McpStatus>;
  mcpReload(): Promise<McpStatus>;
  mcpAccounts(): Promise<McpAccount[]>;
  mcpSetClient(request: { name: string; clientId: string; clientSecret: string | null }): Promise<Result>;
  mcpSignIn(name: string): Promise<Result>;
  mcpCancelSignIn(name: string): Promise<void>;
  mcpSignOut(name: string): Promise<Result>;
  mcpOpenConfig(): Promise<{ ok: boolean; path?: string; error?: string }>;
  on(channel: "turn:update", listener: (turn: LiveTurn) => void): () => void;
  on(channel: "chats:changed", listener: (event: { chatId: string }) => void): () => void;
  on(channel: "panel:shown", listener: (event: { opened: boolean }) => void): () => void;
  on(channel: "main:navigate", listener: (route: Route) => void): () => void;
  on(channel: "briefs:changed", listener: (event: Record<string, never>) => void): () => void;
  on(channel: "awake:state", listener: (state: AwakeState) => void): () => void;
  on(channel: "settings:changed", listener: (state: AppState) => void): () => void;
  on(channel: "memory:changed", listener: (event: Record<string, never>) => void): () => void;
  on(channel: "skills:changed", listener: (event: Record<string, never>) => void): () => void;
  /** The browser was out of touch for a while: load everything again. */
  on(channel: "resync", listener: (event: Record<string, never>) => void): () => void;
  /** Only in a browser, where the assistant runs on a server. */
  web?: WebExtras;
}

/** Whether this device shows notifications, or why it can't. */
export type PushState = "on" | "off" | "blocked" | "needs-install" | "unsupported";

export interface WebExtras {
  signOut(): Promise<void>;
  pushState(): Promise<PushState>;
  /** Has to follow a tap: browsers ask for permission only then. */
  turnPushOn(): Promise<PushState>;
  turnPushOff(): Promise<PushState>;
  testPush(): Promise<boolean>;
  /** How connecting Slack or Google went, when the browser just came back from there. */
  connected: { account: string | null; code: string; providerError?: string } | null;
}

declare global {
  interface Window {
    api: Api;
  }
}

export const api = (): Api => window.api;

/** Where the user's data is, for the pages that say so. */
export const homeName = (): string => (api().web ? "your server" : "your Mac");

/** "Control+Alt+Space" → "⌃⌥Space" */
export function formatHotkey(accelerator: string): string {
  const symbols: Record<string, string> = {
    Control: "⌃",
    Ctrl: "⌃",
    Alt: "⌥",
    Option: "⌥",
    Shift: "⇧",
    Command: "⌘",
    Cmd: "⌘",
    CommandOrControl: "⌘",
  };
  return accelerator
    .split("+")
    .map((part) => symbols[part] ?? part)
    .join("");
}
