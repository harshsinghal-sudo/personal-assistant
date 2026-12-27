const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { SecretStore, resolveSecretRefs } = require("../src/main/secrets");
const { SettingsStore, DEFAULT_MODEL } = require("../src/main/settings");
const { ChatStore, titleFrom } = require("../src/main/store");

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "assistant-test-"));
// Stand-in for safeStorage: reversible, and never the plain text on disk.
const encrypt = (text) => Buffer.from(text, "utf8").reverse();
const decrypt = (blob) => Buffer.from(blob).reverse().toString("utf8");

test("secrets are stored encrypted in a private file and read back", () => {
  const file = path.join(tempDir(), "secrets.json");
  const secrets = new SecretStore({ file, encrypt, decrypt });
  secrets.set("slack_token", "xoxp-very-secret");
  assert.deepEqual(secrets.names(), ["slack_token"]);
  assert.equal(secrets.get("slack_token"), "xoxp-very-secret");
  assert.equal(fs.readFileSync(file, "utf8").includes("xoxp-very-secret"), false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  secrets.remove("slack_token");
  assert.equal(secrets.has("slack_token"), false);
});

test("bad secret names are refused, and an undecryptable value reads as missing", () => {
  const secrets = new SecretStore({
    file: path.join(tempDir(), "secrets.json"),
    encrypt,
    decrypt: () => {
      throw new Error("keychain locked");
    },
  });
  assert.throws(() => secrets.set("bad name!", "x"));
  secrets.set("ok", "value");
  assert.equal(secrets.get("ok"), null);
});

test("${secret:NAME} references are filled in, and missing ones are named", () => {
  const secrets = new SecretStore({ file: path.join(tempDir(), "secrets.json"), encrypt, decrypt });
  secrets.set("token", "abc");
  const { values, missing } = resolveSecretRefs(
    { Authorization: "Bearer ${secret:token}", Other: "${secret:nope}", Plain: "x" },
    secrets
  );
  assert.equal(values.Authorization, "Bearer abc");
  assert.equal(values.Plain, "x");
  assert.deepEqual(missing, ["nope"]);
});

test("settings start from defaults, check every change, and survive a restart", () => {
  const file = path.join(tempDir(), "settings.json");
  const settings = new SettingsStore(file);
  assert.equal(settings.get().model, DEFAULT_MODEL);
  assert.equal(settings.get().privateProvidersOnly, true);
  settings.update({ model: "qwen/qwen3.7-flash", launchAtLogin: true });
  assert.throws(() => settings.update({ model: "not a model id!" }));
  assert.throws(() => settings.update({ unknown: 1 }));
  assert.throws(() => settings.update({ privateProvidersOnly: "yes" }));
  const reopened = new SettingsStore(file);
  assert.equal(reopened.get().model, "qwen/qwen3.7-flash");
  assert.equal(reopened.get().launchAtLogin, true);
});

test("a settings file from an older build still loads, without the settings it no longer has", () => {
  const file = path.join(tempDir(), "settings.json");
  fs.writeFileSync(file, JSON.stringify({ hotkey: "Control+Alt+K", speechModel: "ribbon" }));
  const settings = new SettingsStore(file);
  assert.equal(settings.get().hotkey, "Control+Alt+K");
  assert.equal("speechModel" in settings.get(), false);
});

test("a damaged settings value falls back to its default", () => {
  const file = path.join(tempDir(), "settings.json");
  fs.writeFileSync(file, JSON.stringify({ model: 42, hotkey: "Control+Alt+K" }));
  const settings = new SettingsStore(file);
  assert.equal(settings.get().model, DEFAULT_MODEL);
  assert.equal(settings.get().hotkey, "Control+Alt+K");
});

test("chats keep messages in order, list newest first, and delete with their messages", () => {
  const file = path.join(tempDir(), "data", "assistant.db");
  const store = new ChatStore(file);
  const first = store.createChat("What's on my calendar today?");
  store.addMessage(first, { role: "user", text: "What's on my calendar today?" });
  store.addMessage(first, { role: "assistant", text: "Two meetings.", steps: [{ label: "Calendar · list", state: "done" }] });
  const second = store.createChat("Another");
  store.addMessage(second, { role: "user", text: "Another" });

  const chat = store.getChat(first);
  assert.equal(chat.title, "What's on my calendar today?");
  assert.deepEqual(chat.messages.map((m) => m.role), ["user", "assistant"]);
  assert.deepEqual(chat.messages[1].steps, [{ label: "Calendar · list", state: "done" }]);
  assert.equal(store.listChats()[0].id, second);
  assert.equal(store.listChats()[1].preview, "Two meetings.");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);

  store.deleteChat(first);
  assert.equal(store.getChat(first), null);
  assert.equal(store.hasChat(first), false);
  store.close();
});

test("chat titles come from the first request, cut to a readable length", () => {
  assert.equal(titleFrom("  hello\n  world  "), "hello world");
  assert.ok(titleFrom("word ".repeat(40)).length <= 80);
  assert.equal(titleFrom(""), "New chat");
});
