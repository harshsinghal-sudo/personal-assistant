// End-to-end check: hotkey → type a question → streamed answer, N times in a row; then
// About me reaching the model, and remember saving a note (Step 4); then memory (Phase 3):
// a promise said in passing, search by meaning, and a new chat that knows both.
//   npm run e2e                                         (this checkout, with `electron .`)
//   npm run e2e -- --app out/mac-arm64/Assistant.app    (the packaged app)
//   options: --runs 5
//            --model qwen/qwen3.7-flash   (another model than the app's default)
//            --port 9533                  (to run a second one at the same time)
//
// Needs OPENROUTER_API_KEY set. The app runs against a throwaway data folder, so your
// chats, keys and sign-ins are untouched, and with its own hotkey, so a copy of the
// app that's already running keeps its own. Each hotkey press does what main's
// hotkey handler does: show the panel and send "panel:shown". The OS-level shortcut
// itself isn't pressed; try that by hand.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import electron from "electron";

const { values: options } = parseArgs({
  options: { runs: { type: "string", default: "5" }, app: { type: "string" }, model: { type: "string" }, port: { type: "string", default: "9433" } },
});
const RUNS = Number(options.runs);
const QUESTION = "What day of the week is it today? Answer in one short sentence.";
const PAGE_PORT = Number(options.port);
const MAIN_PORT = PAGE_PORT + 1;
const root = path.join(import.meta.dirname, "..");
const work = mkdtempSync(path.join(tmpdir(), "assistant-e2e-"));
const dataDir = path.join(work, "data");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (!process.env.OPENROUTER_API_KEY) {
  console.error("Set OPENROUTER_API_KEY first.");
  process.exit(2);
}

mkdirSync(dataDir, { recursive: true });
// Watching stays off: the throwaway folder has no sign-ins, and this test is about chat.
writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ hotkey: "Control+Alt+Shift+F19", awake: false, ...(options.model ? { model: options.model } : {}) }));

// The mock keychain keeps this off your real one.
const debugArgs = [`--inspect=${MAIN_PORT}`, `--remote-debugging-port=${PAGE_PORT}`, "--use-mock-keychain"];
const env = { ...process.env, ASSISTANT_DATA_DIR: dataDir };
const app = options.app
  ? spawn(path.join(path.resolve(options.app), "Contents", "MacOS", "Assistant"), debugArgs, { stdio: "ignore", env })
  : spawn(electron, [".", ...debugArgs], { cwd: root, stdio: "ignore", env });

async function json(url) {
  for (let i = 0; i < 120; i++) {
    try {
      return await (await fetch(url)).json();
    } catch {
      await sleep(250);
    }
  }
  throw new Error(`No answer from ${url}`);
}

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  const evaluate = (expression) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      pending.set(n, ({ result }) =>
        result?.exceptionDetails ? reject(new Error(JSON.stringify(result.exceptionDetails))) : resolve(result?.result?.value)
      );
      ws.send(JSON.stringify({ id: n, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    });
  return { evaluate, close: () => ws.close() };
}

// Types into the panel's text box the way a person does, then presses ⏎.
const TYPE_AND_SEND = (text) => `(() => {
  const box = document.querySelector(".composer-input");
  if (!box) return false;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)});
  box.dispatchEvent(new Event("input", { bubbles: true }));
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  return true;
})()`;

const PANEL = `require("electron").BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("#panel"))`;
let failures = 0;
try {
  const [mainTarget] = await json(`http://127.0.0.1:${MAIN_PORT}/json/list`);
  let panelTarget;
  for (let i = 0; i < 40 && !panelTarget; i++) {
    panelTarget = (await json(`http://127.0.0.1:${PAGE_PORT}/json/list`)).find((t) => t.url.includes("#panel"));
    if (!panelTarget) await sleep(250);
  }
  const main = await connect(mainTarget.webSocketDebuggerUrl);
  const panel = await connect(panelTarget.webSocketDebuggerUrl);
  await main.evaluate("globalThis.require = process.mainModule.require; true");
  await sleep(1500);

  // What the app offers before any question: Slack's sign-in row, one Google Workspace
  // row for Gmail, Calendar and Drive (with its client secret field), and no voice left.
  const state = await panel.evaluate("window.api.appState()");
  const accounts = await panel.evaluate("window.api.mcpAccounts()");
  const shape = {
    slackRow: accounts.some((a) => a.name === "slack" && a.preset === "slack"),
    googleRow:
      accounts.filter((a) => /gmail|google/i.test(a.name)).map((a) => a.name).join() === "google" &&
      accounts.some((a) => a.name === "google" && a.title === "Google Workspace" && a.needsClientSecret),
    noVoiceSettings: !("speechModel" in state.settings) && !("extraAccounts" in state.settings),
    noVoiceApi: await panel.evaluate(`!("transcribe" in window.api) && !("openWhisprStatus" in window.api)`),
    hotkeyOk: state.hotkey.ok,
  };
  const shapeOk = Object.values(shape).every(Boolean);
  if (!shapeOk) failures++;
  console.log(`${shapeOk ? "✓" : "✗"} app shape: ${JSON.stringify(shape)}`);

  const pressHotkey = () =>
    main.evaluate(`(() => { const w = ${PANEL}; const was = w.isVisible(); w.showInactive(); w.webContents.send("panel:shown", { opened: !was }); })()`);

  for (let run = 1; run <= RUNS; run++) {
    const before = await panel.evaluate("window.api.liveTurns().then((t) => t.map((x) => x.id))");
    await pressHotkey();
    await sleep(300);
    const focused = await panel.evaluate(`document.activeElement?.classList.contains("composer-input") ?? false`);
    const sentAt = Date.now();
    const typed = await panel.evaluate(TYPE_AND_SEND(QUESTION));
    let turn = null;
    for (let i = 0; typed && i < 600; i++) {
      await sleep(100);
      turn = (await panel.evaluate("window.api.liveTurns()")).find((t) => !before.includes(t.id)) ?? null;
      if (turn && turn.status !== "running") break;
    }
    const answer = turn?.parts?.filter((p) => p.type === "text").map((p) => p.text).join("") ?? "";
    const ok = focused && turn?.status === "done" && turn.user.text === QUESTION && answer.length > 0;
    if (!ok) failures++;
    const ms = turn?.endedAt ? turn.endedAt - sentAt : null;
    const detail = ok
      ? `${ms} ms · ${answer.replace(/\s+/g, " ").slice(0, 70)}`
      : `focused=${focused} typed=${typed} status=${turn?.status ?? "no turn"} ${turn?.error ?? ""}`;
    console.log(`${ok ? "✓" : "✗"} run ${run}: ${detail}`);
    await sleep(400);
    await main.evaluate(`${PANEL}.hide()`);
    await sleep(300);
  }
  // Step 4 (PRD v5.0, Context): About me reaches the model, and remember saves a note.
  const ask = async (text) => {
    const before = await panel.evaluate("window.api.liveTurns().then((t) => t.map((x) => x.id))");
    await pressHotkey();
    await sleep(300);
    await panel.evaluate(TYPE_AND_SEND(text));
    let turn = null;
    for (let i = 0; i < 600; i++) {
      await sleep(100);
      turn = (await panel.evaluate("window.api.liveTurns()")).find((t) => !before.includes(t.id)) ?? null;
      if (turn && turn.status !== "running") break;
    }
    await main.evaluate(`${PANEL}.hide()`);
    await sleep(300);
    return { turn, answer: turn?.parts?.filter((p) => p.type === "text").map((p) => p.text).join("") ?? "" };
  };
  const check = (ok, label, detail) => {
    if (!ok) failures++;
    console.log(`${ok ? "✓" : "✗"} ${label}: ${detail}`);
  };
  const saved = await panel.evaluate(`window.api.saveProfile({
    you: { name: "Morgan Test", slackUserId: "", title: "QA lead", timeZone: "" },
    workAreas: [{ name: "Payments", description: "Refunds and payouts", terms: ["refund", "payout"] }],
    keyPeople: [], priorityChannels: [], mutedChannels: [],
    writing: { signOff: "", tone: "", samples: [] }, notes: ""
  })`);
  const about = await ask("In one short sentence: what's my name and what do I work on?");
  check(
    saved?.ok && about.turn?.status === "done" && /Morgan/i.test(about.answer) && /payment|refund|payout/i.test(about.answer),
    "about me reaches the model",
    about.answer.replace(/\s+/g, " ").slice(0, 90) || about.turn?.error || "no answer"
  );
  const remember = await ask("Remember that my manager is Priya Shah.");
  const notes = await panel.evaluate("window.api.memoryOverview().then((memory) => memory.facts)");
  const noteStep = remember.turn?.parts?.find((p) => p.type === "tool" && p.note);
  check(
    remember.turn?.status === "done" && notes.some((n) => /Priya Shah/i.test(n.text)) && Boolean(noteStep),
    "remember saves a note",
    notes.map((n) => n.text).join(" | ") || remember.turn?.error || "no note"
  );

  // Phase 3 (PRD, Memory): a promise said in passing lands on the plate, search finds a fact
  // by what it means ("report to" is nowhere in the note), and a new chat knows them.
  const until = async (look) => {
    const giveUpAt = Date.now() + 20_000;
    while (Date.now() < giveUpAt) {
      const found = await look();
      if (found) return found;
      await sleep(250);
    }
    return null;
  };
  await ask("By the way, I promised Arjun I'd send him the refund numbers by tomorrow evening.");
  const promise = await until(async () =>
    (await panel.evaluate("window.api.listBriefs().then((page) => page.plate)")).find((m) => /refund/i.test(m.what))
  );
  check(
    promise?.kind === "promise" && /Arjun/i.test(`${promise.who} ${promise.what}`) && promise.dueAt > Date.now(),
    "a promise lands on your plate",
    promise ? `${promise.what} · ${promise.who} · ${promise.dueAt ? new Date(promise.dueAt).toLocaleString("en-GB") : "no date"}` : "nothing on the plate"
  );
  const hit = await until(async () =>
    (await panel.evaluate(`window.api.searchMemory("who do I report to?")`)).slice(0, 2).find((h) => /Priya Shah/i.test(h.text))
  );
  check(Boolean(hit), "memory is found by meaning", hit ? `${hit.what}: ${hit.text.replace(/\s+/g, " ").slice(0, 80)}` : "not found");
  const known = await panel.evaluate("window.api.liveTurns().then((t) => t.map((x) => x.id))");
  await panel.evaluate(`window.api.sendTurn({ chatId: null, text: "In one short sentence: who's my manager, and what did I promise Arjun?" })`);
  const fresh = await until(async () =>
    (await panel.evaluate("window.api.liveTurns()")).find((t) => !known.includes(t.id) && t.status !== "running")
  );
  const recalled = fresh?.parts?.filter((p) => p.type === "text").map((p) => p.text).join("") ?? "";
  check(
    fresh?.status === "done" && /Priya/i.test(recalled) && /refund/i.test(recalled),
    "a new chat knows both",
    recalled.replace(/\s+/g, " ").slice(0, 110) || fresh?.error || "no answer"
  );

  main.close();
  panel.close();
} finally {
  app.kill();
  await sleep(500);
  rmSync(work, { recursive: true, force: true });
}
console.log(failures ? `${failures} check(s) failed` : `all passed (${RUNS} runs)`);
process.exit(failures ? 1 : 0);
