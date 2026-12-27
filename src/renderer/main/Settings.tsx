import { useCallback, useEffect, useState } from "react";
import { api, formatHotkey, type McpAccount, type McpStatus, type Settings as SettingsValues } from "../lib/api";
import { useAppState } from "../lib/hooks";
import { Row, Section, Status, Toggle } from "../components/SettingsParts";
import { AboutMeSection } from "./AboutMe";
import { AwakeSection, MemorySettings } from "./AwakeSettings";
import { DeviceSection } from "./DeviceSettings";

// Models that support tools on OpenRouter; the first is the default until the
// Step 6 eval (PRD D3). Any other OpenRouter model id can be typed in.
const SUGGESTED_MODELS = [
  { id: "anthropic/claude-haiku-5.5", label: "Claude Haiku 5.5 (default)" },
  { id: "qwen/qwen3.7-flash", label: "Qwen 3.7 Flash (cheaper)" },
  { id: "deepseek/deepseek-v4.1-flash-1017", label: "DeepSeek V4.1 Flash (cheaper)" },
];


/** Turns a key press into an Electron accelerator, or null while only modifiers are down. */
function acceleratorFrom(event: KeyboardEvent): string | null {
  const modifiers = [
    event.ctrlKey && "Control",
    event.altKey && "Alt",
    event.shiftKey && "Shift",
    event.metaKey && "Command",
  ].filter(Boolean) as string[];
  const code = event.code;
  let key: string | null = null;
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit[0-9]$/.test(code)) key = code.slice(5);
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) key = code;
  else if (code === "Space") key = "Space";
  if (!key || modifiers.length === 0) return null;
  return [...modifiers, key].join("+");
}

function HotkeyRow({ hotkey, error, onSave }: { hotkey: string; error: string | null; onSave: (value: string) => Promise<string | null> }) {
  const [capturing, setCapturing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (!capturing) return;
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      if (event.key === "Escape") {
        setCapturing(false);
        return;
      }
      const accelerator = acceleratorFrom(event);
      if (!accelerator) return;
      setCapturing(false);
      void onSave(accelerator).then(setProblem);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [capturing, onSave]);
  return (
    <Row
      label="Hotkey"
      hint={
        problem ?? error ?? "Opens the quick panel from anywhere. Press it again to hide it."
      }
    >
      <kbd className="kbd">{capturing ? "Press keys…" : formatHotkey(hotkey)}</kbd>
      <button className="btn" onClick={() => setCapturing((value) => !value)}>
        {capturing ? "Cancel" : "Change"}
      </button>
    </Row>
  );
}

function AnswersSection({
  settings,
  keySource,
  save,
  reload,
}: {
  settings: SettingsValues;
  keySource: "saved" | "environment" | null;
  save: (patch: Partial<SettingsValues>) => Promise<string | null>;
  reload: () => void;
}) {
  const [key, setKey] = useState("");
  const [keyMessage, setKeyMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [customModel, setCustomModel] = useState("");
  const [modelError, setModelError] = useState<string | null>(null);
  const suggested = SUGGESTED_MODELS.some((m) => m.id === settings.model);

  const saveKey = async () => {
    const result = await api().setApiKey(key);
    if (!result.ok) {
      setKeyMessage({ ok: false, text: result.error ?? "Couldn't save the key." });
      return;
    }
    setKey("");
    reload();
    const test = await api().testApiKey();
    setKeyMessage(test.ok ? { ok: true, text: "Saved. OpenRouter accepted it." } : { ok: false, text: `Saved, but: ${test.error}` });
  };

  return (
    <Section title="Answers" note="Requests and the tool results they need go to OpenRouter, which picks a provider for the model.">
      <Row
        label="OpenRouter key"
        hint={
          keyMessage ? (
            <span className={keyMessage.ok ? "text-ok" : "text-err"}>{keyMessage.text}</span>
          ) : keySource === "saved" ? (
            api().web ? "Saved, encrypted on your server." : "Saved, encrypted with your macOS keychain."
          ) : keySource === "environment" ? (
            api().web ? "Using the server's key, shared by everyone on it. Save your own here to use that instead." : "Using OPENROUTER_API_KEY from the environment. Save one here to keep it."
          ) : (
            <>
              Needed for answers. Get one at{" "}
              <a href="https://openrouter.ai/keys" target="_blank" rel="noreferrer">
                openrouter.ai/keys
              </a>
              .
            </>
          )
        }
      >
        <Status ok={keySource !== null}>{keySource ? (keySource === "saved" ? "Saved" : "From environment") : "Not set"}</Status>
      </Row>
      <div className="flex flex-wrap gap-2">
        <input
          className="field flex-1 basis-full wide:basis-0"
          type="password"
          placeholder="sk-or-…"
          autoComplete="off"
          value={key}
          onChange={(event) => setKey(event.target.value)}
          onKeyDown={(event) => event.key === "Enter" && key.trim() && void saveKey()}
        />
        <button className="btn btn-primary" disabled={!key.trim()} onClick={() => void saveKey()}>
          Save
        </button>
        {keySource && (
          <button
            className="btn"
            onClick={() =>
              void api()
                .testApiKey()
                .then((r) => setKeyMessage(r.ok ? { ok: true, text: "OpenRouter accepted the key." } : { ok: false, text: r.error ?? "Didn't work." }))
            }
          >
            Test
          </button>
        )}
        {keySource === "saved" && (
          <button
            className="btn"
            onClick={() =>
              void api()
                .clearApiKey()
                .then(() => {
                  setKeyMessage(null);
                  reload();
                })
            }
          >
            Remove
          </button>
        )}
      </div>
      <Row label="Model" hint={modelError ?? "Any OpenRouter model that supports tools works."}>
        <select
          className="field w-72 max-w-full"
          value={suggested ? settings.model : "custom"}
          onChange={(event) => {
            if (event.target.value === "custom") {
              setCustomModel(suggested ? "" : settings.model);
              return;
            }
            void save({ model: event.target.value }).then(setModelError);
          }}
        >
          {SUGGESTED_MODELS.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
          <option value="custom">{suggested ? "Other…" : `Other: ${settings.model}`}</option>
        </select>
      </Row>
      {!suggested || customModel ? (
        <div className="flex gap-2">
          <input
            className="field flex-1 font-mono"
            placeholder="provider/model"
            value={customModel || (suggested ? "" : settings.model)}
            onChange={(event) => setCustomModel(event.target.value)}
          />
          <button className="btn" disabled={!customModel.trim()} onClick={() => void save({ model: customModel.trim() }).then(setModelError)}>
            Use
          </button>
        </div>
      ) : null}
      <Row
        label="Private providers only"
        hint="OpenRouter sends requests only to providers that don't keep or train on them. Some models may be unavailable."
      >
        <Toggle checked={settings.privateProvidersOnly} onChange={(value) => void save({ privateProvidersOnly: value })} />
      </Row>
    </Section>
  );
}

const SIGN_IN_MESSAGES: Record<string, string> = {
  NOT_CONFIGURED: "Add the app's client ID first.",
  REGISTRATION_FAILED: "The server wouldn't register this app. Ask its admin for a client ID.",
  oauth_cancelled: "Sign-in was cancelled.",
  oauth_timeout: "Sign-in timed out.",
  oauth_denied: "Access wasn't granted.",
  ports_busy: "The sign-in port is busy. Close other sign-ins and try again.",
  DISCOVERY_FAILED: "Couldn't reach the server's sign-in.",
  TOKEN_REFUSED: "The server refused the sign-in.",
  oauth_state_mismatch: "That sign-in had already ended. Press Connect to start again.",
};

/** Why a sign-in didn't work. The app that comes with the repo is its owner's to fix, not the user's. */
function signInProblem(result: { code?: string; providerError?: string }, account: McpAccount): string {
  if (account.sharedApp && result.code === "TOKEN_REFUSED") {
    const reason = result.providerError ? ` (${result.providerError})` : "";
    return `${account.title} refused the app that comes with Assistant${reason}. Ask whoever shared Assistant with you to check it.`;
  }
  return SIGN_IN_MESSAGES[result.code ?? ""] ?? "Sign-in didn't work.";
}

/** A Slack app manifest with this app's redirect URL and read-only user scopes. */
function slackManifest(account: McpAccount): string {
  return JSON.stringify(
    {
      display_information: { name: "Assistant", description: "My personal assistant: reads Slack for me." },
      oauth_config: {
        redirect_urls: account.redirectUri ? [account.redirectUri] : [],
        scopes: { user: account.scopes },
      },
      settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false },
    },
    null,
    2
  );
}

/** An address to paste somewhere else: shown, and copied when pressed. */
function CopyText({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="link-btn break-all text-left"
      title="Copy"
      onClick={() =>
        void api()
          .copyText(text)
          .then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          })
      }
    >
      <code>{copied ? "Copied" : text}</code>
    </button>
  );
}

/** What to set up on the provider's side before the app can sign in. */
function SetupSteps({ account }: { account: McpAccount }) {
  const [copied, setCopied] = useState(false);
  if (account.preset === "slack") {
    return (
      <ol className="setup-steps">
        <li>
          At{" "}
          <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer">
            api.slack.com/apps
          </a>
          : Create New App → From a manifest → your work workspace, and paste this manifest.{" "}
          <button
            className="link-btn"
            onClick={() =>
              void api()
                .copyText(slackManifest(account))
                .then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                })
            }
          >
            {copied ? "Copied" : "Copy app manifest"}
          </button>
        </li>
        <li>
          In the app's settings, open <b>Agents</b> (or Agents &amp; AI Apps) and turn on the <b>Slack MCP Server</b>. Without it, Slack refuses the app even after you sign in.
        </li>
        <li>Keep the app internal to your workspace. Slack's MCP server works only for internal and Marketplace apps, and your workspace admin has to approve it.</li>
        <li>From Basic Information → App Credentials, paste the Client ID and Client Secret below.</li>
        {api().web && account.redirectUri && (
          <li>
            Already have the app from the Mac version? Use the same one: under OAuth &amp; Permissions → Redirect URLs, add{" "}
            <CopyText text={account.redirectUri} />, press Save URLs, and paste its Client ID and Secret below.
          </li>
        )}
      </ol>
    );
  }
  if (account.preset === "google") {
    return (
      <ol className="setup-steps">
        <li>
          In{" "}
          <a href={GOOGLE_CONSOLE} target="_blank" rel="noreferrer">
            Google Cloud
          </a>
          , in one project, turn on the <b>Gmail API</b>, <b>Google Calendar API</b> and <b>Google Drive API</b>, and their MCP services:{" "}
          <b>Gmail MCP API</b>, <b>Google Calendar MCP API</b>, <b>Google Drive MCP API</b>. (
          <a href={GOOGLE_GUIDE} target="_blank" rel="noreferrer">
            Google's guide
          </a>
          )
        </li>
        <li>
          Under Google Auth Platform → Audience, pick <b>Internal</b> if you can: it's for your company's accounts only, and sign-ins don't expire. With External, add yourself as a test user; you'll sign in again every 7 days.
        </li>
        {api().web && account.redirectUri ? (
          <li>
            Under Clients, create a <b>Web application</b> client, add <CopyText text={account.redirectUri} /> under Authorized redirect URIs, and tick{" "}
            <b>Use this client for an AI-powered agent</b>. Without the tick, Google refuses every request.
          </li>
        ) : (
          <li>
            Under Clients, create a <b>Desktop app</b> client and tick <b>Use this client for an AI-powered agent</b>. Without the tick, Google refuses every request.
          </li>
        )}
        <li>Paste its Client ID and Client secret below, then Connect with your work Google account. One sign-in covers Gmail, Calendar and Drive.</li>
      </ol>
    );
  }
  return null;
}

const GOOGLE_CONSOLE = "https://console.cloud.google.com/apis/library";
const GOOGLE_GUIDE = "https://developers.google.com/workspace/guides/configure-mcp-servers";

function AccountRow({ account, onChange }: { account: McpAccount; onChange: () => void }) {
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [editing, setEditing] = useState(false);
  // In a browser, signing in leaves this page; how it went comes back with the user.
  const [message, setMessage] = useState<string | null>(() => {
    const back = api().web?.connected;
    return back && back.account === account.name && back.code !== "ok" ? signInProblem(back, account) : null;
  });
  const missingSecret =
    account.hasClient && account.needsClientSecret && !account.hasClientSecret && !account.clientFromConfig && !account.sharedApp;
  // A server that registers the app itself needs no client ID, unless registration failed.
  const [needsClient, setNeedsClient] = useState(false);
  const selfRegister = account.selfRegister && !needsClient;
  const showFields =
    !account.clientFromConfig && !account.signedIn && (editing || missingSecret || (!account.hasClient && !selfRegister));

  const signIn = async () => {
    setMessage(null);
    const result = await api().mcpSignIn(account.name);
    if (!result.ok) {
      setMessage(signInProblem(result, account));
      if (result.code === "NOT_CONFIGURED" || result.code === "REGISTRATION_FAILED") setNeedsClient(true);
    }
    onChange();
  };
  const save = async () => {
    const result = await api().mcpSetClient({
      name: account.name,
      clientId: clientId.trim(),
      clientSecret: clientSecret.trim() || null,
    });
    if (!result.ok) {
      setMessage("Couldn't save that. Check the client ID and secret have no spaces.");
    } else {
      setMessage(null);
      setEditing(false);
      setClientId("");
      setClientSecret("");
    }
    onChange();
  };

  // Back from the user's own app to the one that comes with the repo.
  const useSharedApp = async () => {
    const result = await api().mcpSetClient({ name: account.name, clientId: "", clientSecret: null });
    setMessage(result.ok ? null : "Couldn't switch back.");
    setEditing(false);
    onChange();
  };

  const asking = account.tools.filter((t) => t.offered && !t.readOnly).length;
  const toolsOn = `${account.offeredCount} tools are on${asking ? `; ${asking} of them ask you first` : ", all read-only"}.`;
  const hint =
    message ??
    (account.signedIn
      ? account.status === "ready"
        ? `Connected. ${toolsOn}`
        : account.status === "needs_sign_in" && account.preset === "google"
          ? account.sharedApp
            ? "Google refused the sign-in. Disconnect and connect again. If that doesn't help, ask whoever shared Assistant with you to check its Google client."
            : "Google refused the sign-in. Check the client has Use this client for an AI-powered agent ticked, then disconnect and connect again."
          : (account.error ?? "Connected.")
      : missingSecret
        ? "Add the app's client secret too."
        : account.signingIn
          ? "Finish signing in in your browser."
          : account.sharedApp
            ? "Sign in with your own account in the browser. Nothing to set up."
            : account.hasClient
              ? "Ready to connect, with your own app."
              : selfRegister
                ? "Signs in with your account in the browser. No app to set up."
                : "Not set up yet.");

  return (
    <div className="rounded-lg border border-ink-800 p-3">
      <Row label={account.title} hint={hint}>
        <Status ok={account.signedIn ? account.status !== "error" : null}>{account.signedIn ? "Connected" : "Off"}</Status>
        {account.signingIn ? (
          <button className="btn" onClick={() => void api().mcpCancelSignIn(account.name).then(onChange)}>
            Cancel
          </button>
        ) : account.signedIn ? (
          <button className="btn" onClick={() => void api().mcpSignOut(account.name).then(onChange)}>
            Disconnect
          </button>
        ) : selfRegister && !account.hasClient ? (
          <button className="btn btn-primary" onClick={() => void signIn()}>
            Connect
          </button>
        ) : account.hasClient && !missingSecret ? (
          <>
            {!account.clientFromConfig && !account.selfRegister && !account.sharedApp && (
              <button className="btn" onClick={() => setEditing((value) => !value)}>
                {editing ? "Keep app" : "Change app"}
              </button>
            )}
            <button className="btn btn-primary" onClick={() => void signIn()}>
              Connect
            </button>
          </>
        ) : null}
      </Row>
      {account.signedIn && account.tools.length > 0 && <ToolList tools={account.tools} />}
      {account.signedIn && account.fixUrl && (
        <a className="mt-1 inline-block text-[12px] text-accent underline" href={account.fixUrl} target="_blank" rel="noreferrer">
          {account.sharedApp ? "Open the app's settings (its owner only)" : "Open the app's settings"}
        </a>
      )}
      {account.hasSharedApp && !account.signedIn && !account.signingIn && (
        <p className="mt-1 text-[12px]">
          <button className="link-btn" onClick={() => (account.sharedApp ? setEditing((value) => !value) : void useSharedApp())}>
            {!account.sharedApp ? "Use the app that comes with Assistant" : editing ? "Keep the app that comes with Assistant" : "Use my own app instead"}
          </button>
        </p>
      )}
      {showFields && (
        <>
          {(!account.hasClient || account.sharedApp) && <SetupSteps account={account} />}
          <div className="mt-2 flex flex-wrap gap-2">
            <input className="field flex-1 basis-40" placeholder="Client ID" value={clientId} onChange={(e) => setClientId(e.target.value)} />
            {account.needsClientSecret && (
              <input
                className="field flex-1 basis-40"
                type="password"
                placeholder="Client secret"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
              />
            )}
            <button
              className="btn"
              disabled={!clientId.trim() || (account.needsClientSecret && !clientSecret.trim())}
              onClick={() => void save()}
            >
              Save
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** What a signed-in server offers the assistant, and what it holds back. */
function ToolList({ tools }: { tools: McpAccount["tools"] }) {
  const offered = tools.filter((t) => t.offered);
  const held = tools.filter((t) => !t.offered);
  return (
    <details className="mt-2 text-[12px] text-ink-400">
      <summary className="cursor-pointer">
        {offered.length} of {tools.length} tools offered
      </summary>
      {offered.length > 0 && (
        <p className="mt-1">
          <span className="text-ink-300">Offered:</span>{" "}
          {offered.map((t) => `${t.service ? `${t.service}: ` : ""}${t.name}${t.readOnly ? "" : " (asks first)"}`).join(", ")}
        </p>
      )}
      {held.length > 0 && (
        <p className="mt-1">
          <span className="text-ink-300">Not offered</span> (not marked read-only{api().web ? "" : '; add to "allowTools" in mcp.json to offer'}):{" "}
          {held.map((t) => `${t.service ? `${t.service}: ` : ""}${t.name}`).join(", ")}
        </p>
      )}
    </details>
  );
}

function ToolsSection() {
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [accounts, setAccounts] = useState<McpAccount[]>([]);
  const [loading, setLoading] = useState(false);
  const refresh = useCallback(() => {
    void api().mcpStatus().then(setStatus);
    void api().mcpAccounts().then(setAccounts);
  }, []);
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, [refresh]);
  // Back from Slack or Google: show how it went, once the rows are there.
  const connected = api().web?.connected;
  const loaded = accounts.length > 0;
  useEffect(() => {
    if (connected && loaded) document.getElementById("tool-servers")?.scrollIntoView();
  }, [connected, loaded]);
  const accountNames = new Set(accounts.map((a) => a.name));
  const servers = (status?.servers ?? []).filter((s) => !accountNames.has(s.name));
  return (
    <Section
      id="tool-servers"
      title="Tool servers"
      note="Tools the assistant can use. Reading runs on its own; anything that changes something waits for your approval."
    >
      {connected && !connected.account && <p className="text-[12px] text-err">{SIGN_IN_MESSAGES[connected.code] ?? "Sign-in didn't work."}</p>}
      {accounts.map((account) => (
        <AccountRow key={account.name} account={account} onChange={refresh} />
      ))}
      {servers.map((server) => (
        <Row
          key={server.name}
          label={server.title ?? server.name}
          hint={server.error ?? `${server.offeredCount} of ${server.toolCount} tools offered`}
        >
          <Status ok={server.status === "ready" ? true : server.status === "error" ? false : null}>{server.status.replace(/_/g, " ")}</Status>
        </Row>
      ))}
      {status?.configErrors.map((error) => (
        <p key={error} className="text-[12px] text-err">
          {error}
        </p>
      ))}
      <div className="flex gap-2">
        {!api().web && (
          <button className="btn" onClick={() => void api().mcpOpenConfig()}>
            Edit mcp.json
          </button>
        )}
        <button
          className="btn"
          disabled={loading}
          onClick={() => {
            setLoading(true);
            void api()
              .mcpReload()
              .then((next) => {
                setStatus(next);
                setLoading(false);
                refresh();
              });
          }}
        >
          {loading ? "Starting…" : "Reload"}
        </button>
      </div>
    </Section>
  );
}

function SecretsSection() {
  const [names, setNames] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(() => void api().listSecrets().then(setNames), []);
  useEffect(refresh, [refresh]);
  return (
    <Section
      title="Secrets"
      note={
        <>
          Tokens for tool servers, encrypted on this Mac. Use one in mcp.json as <code>{"${secret:NAME}"}</code> in a server's env or headers.
        </>
      }
    >
      {names.map((secret) => (
        <Row key={secret} label={secret}>
          <span className="font-mono text-[12px] text-ink-400">••••••••</span>
          <button className="btn" onClick={() => void api().removeSecret(secret).then(refresh)}>
            Remove
          </button>
        </Row>
      ))}
      <div className="flex gap-2">
        <input className="field w-48 font-mono" placeholder="NAME" value={name} onChange={(e) => setName(e.target.value)} />
        <input className="field flex-1" type="password" placeholder="Value" value={value} onChange={(e) => setValue(e.target.value)} />
        <button
          className="btn"
          disabled={!name.trim() || !value}
          onClick={() =>
            void api()
              .setSecret({ name: name.trim(), value })
              .then((r) => {
                if (!r.ok) {
                  setError(r.error ?? "Couldn't save it.");
                  return;
                }
                setError(null);
                setName("");
                setValue("");
                refresh();
              })
          }
        >
          Add
        </button>
      </div>
      {error && <p className="text-[12px] text-err">{error}</p>}
    </Section>
  );
}

export function SettingsPage() {
  const [state, reload] = useAppState();
  const save = useCallback(
    async (patch: Partial<SettingsValues>) => {
      const result = await api().updateSettings(patch);
      reload();
      return result.ok ? null : result.error;
    },
    [reload]
  );
  if (!state) return null;
  const { settings } = state;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="drag flex h-12 shrink-0 items-center border-b border-ink-800 px-4 wide:px-5">
        <h1 className="text-[13px] font-medium text-ink-200">Settings</h1>
      </header>
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-2xl flex-col gap-4 p-3 wide:p-6">
          {api().web && <DeviceSection notify={settings.notify} />}
          <AboutMeSection />
          <AwakeSection settings={settings} save={save} />
          <MemorySettings settings={settings} save={save} />
          {!api().web && (
            <Section title="Shortcut">
              <HotkeyRow hotkey={settings.hotkey} error={state.hotkey.ok ? null : state.hotkey.error} onSave={(hotkey) => save({ hotkey })} />
            </Section>
          )}
          <AnswersSection settings={settings} keySource={state.apiKeySource} save={save} reload={reload} />
          <ToolsSection />
          {api().web ? (
            <p className="px-2 text-[12px] text-ink-400">Assistant v{state.version}</p>
          ) : (
            <>
              <SecretsSection />
              <Section title="General">
                <Row label="Open at login">
                  <Toggle checked={settings.launchAtLogin} onChange={(value) => void save({ launchAtLogin: value })} />
                </Row>
                <Row label="Data folder" hint={<span className="font-mono">{state.dataDir}</span>}>
                  <span className="text-[12px] text-ink-400">v{state.version}</span>
                </Row>
              </Section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
