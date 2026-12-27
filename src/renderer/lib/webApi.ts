// window.api in a browser: the same calls the Mac app's windows make, sent to the server,
// and what the server says while the page is open. It also does what only the browser can:
// copying, opening links, notifications, and going to Slack or Google to sign in.

import type { Api, PushState, Route, WebExtras } from "./api";
import { CHANNELS } from "./channels";

const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
/** Away for longer than this, the page loads everything again. */
const AWAY_MS = 5_000;

/** Something to tell the user at the bottom of the page, with what they can press. */
export interface Notice {
  text: string;
  link?: { label: string; url: string };
  copy?: string;
}

type Effect = { type: "copy"; text: string } | { type: "open"; url: string } | { type: "navigate"; route: Route };

export interface WebApp {
  api: Api;
  /** Where the page was opened: a notification's card, or Settings after connecting. */
  firstRoute: Route | null;
  onSignedOut(listener: () => void): () => void;
  onNotice(listener: (notice: Notice | null) => void): () => void;
}

/** Who this browser is signed in as; null when nobody. Throws when the server can't be reached. */
export async function readSession(): Promise<{ id: string; pushKey: string } | null> {
  const response = await fetch("/api/session");
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(`The server answered ${response.status}`);
  return response.json();
}

/** @returns null when it worked, or why it didn't */
export async function signInWith(passcode: string): Promise<string | null> {
  try {
    const response = await post("/api/sign-in", { passcode });
    return response.ok ? null : ((await response.json()).error ?? "That didn't work.");
  } catch {
    return "Couldn't reach the server. Check your connection.";
  }
}

const post = (path: string, body: object) =>
  fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const linkTo = (url: string) => {
  const { hostname } = new URL(url);
  const name = hostname.endsWith(".slack.com") ? "Slack" : hostname === "mail.google.com" ? "Gmail" : hostname === "meet.google.com" ? "Meet" : "";
  return { label: name ? `Open ${name}` : "Open", url };
};

/** What the address says after the #, taken out of it once read. */
function takeRoute(): { route: Route | null; connected: WebExtras["connected"] } {
  const hash = new URLSearchParams(window.location.hash.slice(1));
  if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
  const page = hash.get("page");
  const code = hash.get("code");
  const route: Route | null =
    page === "settings" || page === "foryou" || page === "memory" || page === "chats"
      ? { page, ...(Number(hash.get("brief")) ? { briefId: Number(hash.get("brief")) } : {}) }
      : null;
  return {
    route,
    connected: code ? { account: hash.get("account"), code, providerError: hash.get("reason") ?? undefined } : null,
  };
}

export function startWebApp({ pushKey }: { pushKey: string }): WebApp {
  const { route: firstRoute, connected } = takeRoute();
  const listeners = new Map<string, Set<(payload: never) => void>>();
  const emit = (channel: string, payload: unknown = {}) => {
    for (const listener of [...(listeners.get(channel) ?? [])]) listener(payload as never);
  };
  const on = (channel: string, listener: (payload: never) => void) => {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel)!.add(listener);
    return () => void listeners.get(channel)?.delete(listener);
  };
  const notice = (value: Notice | null) => emit("web:notice", value);

  // Calls --------------------------------------------------------------------------

  const copy = async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  };

  /** What the server asked the browser to do. A phone may allow it only from a tap: then there's a button for it. */
  const run = async (effects: Effect[], copied: Promise<boolean> | null) => {
    const wanted: Notice = { text: "" };
    let done = false;
    for (const effect of effects) {
      if (effect.type === "navigate") emit("main:navigate", effect.route);
      if (effect.type === "copy") {
        done = (await copied) || (await copy(effect.text));
        if (!done) wanted.copy = effect.text;
      }
      if (effect.type === "open" && !window.open(effect.url, "_blank")) wanted.link = linkTo(effect.url);
    }
    if (!wanted.copy && !wanted.link) return;
    notice({ ...wanted, text: wanted.copy ? "Copy your reply, then paste it there." : done ? "Reply copied. Paste it there." : "Ready." });
  };

  const call = async (channel: string, args: unknown[], copied: ((effects: Effect[]) => Promise<boolean>) | null = null) => {
    let response: Response;
    try {
      response = await post("/api/call", { channel, args });
    } catch (error) {
      notice({ text: "Can't reach the server. Check your connection." });
      throw error;
    }
    if (response.status === 401) {
      emit("web:signed-out");
      throw new Error("Signed out");
    }
    const answer = await response.json();
    if (!response.ok) throw new Error(answer.error ?? `The server answered ${response.status}`);
    await run(answer.effects, copied ? copied(answer.effects) : null);
    return answer.result;
  };

  const calls = Object.fromEntries(
    Object.entries(CHANNELS).map(([name, channel]) => [name, (...args: unknown[]) => call(channel, args)])
  ) as unknown as Pick<Api, keyof typeof CHANNELS>;

  /**
   * Go on a card may copy a reply. Phones let a page copy only while the tap is fresh, and
   * the answer comes later, so the copying starts now and is given its text when it's here.
   */
  const goBrief: Api["goBrief"] = (request) => {
    let give: (blob: Blob) => void = () => {};
    let giveUp: (reason: Error) => void = () => {};
    let writing: Promise<boolean> | null = null;
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      const later = new Promise<Blob>((resolve, reject) => {
        give = resolve;
        giveUp = reject;
      });
      later.catch(() => {});
      try {
        writing = navigator.clipboard.write([new ClipboardItem({ "text/plain": later })]).then(
          () => true,
          () => false
        );
      } catch {
        writing = null;
      }
    }
    const nothing = new Error("Nothing to copy");
    return call(CHANNELS.goBrief, [request], async (effects) => {
      const text = effects.find((effect) => effect.type === "copy")?.text;
      if (text === undefined || !writing) {
        giveUp(nothing);
        return false;
      }
      give(new Blob([text], { type: "text/plain" }));
      return writing;
    }).catch((error) => {
      giveUp(nothing);
      return { ok: false, error: error instanceof Error && error.message === "Signed out" ? "Sign in again." : "That didn't reach the assistant. Try again." };
    });
  };

  // News from the server ----------------------------------------------------------

  let source: EventSource | null = null;
  let tries = 0;
  let retry: number | undefined;
  let opened = false;

  const connect = () => {
    window.clearTimeout(retry);
    source?.close();
    const stream = new EventSource("/api/events");
    source = stream;
    stream.onopen = () => {
      tries = 0;
      // What happened while it was away was missed.
      if (opened) emit("resync");
      opened = true;
    };
    stream.onmessage = (event) => {
      const { channel, payload } = JSON.parse(event.data);
      emit(channel, payload);
    };
    stream.onerror = () => {
      // Left open, the browser is already trying again by itself.
      if (stream.readyState !== EventSource.CLOSED || source !== stream) return;
      const wait = RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)];
      retry = window.setTimeout(() => {
        readSession().then(
          (session) => (session ? connect() : emit("web:signed-out")),
          () => connect()
        );
      }, wait);
    };
  };
  connect();
  let hiddenAt = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") hiddenAt = Date.now();
    // A phone cuts the connection of an app in the background, sometimes without saying so.
    else if (Date.now() - hiddenAt > AWAY_MS) connect();
  });

  // Notifications -----------------------------------------------------------------

  const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const worker = "serviceWorker" in navigator ? navigator.serviceWorker.register("/sw.js").catch(() => null) : Promise.resolve(null);
  if ("serviceWorker" in navigator) {
    // A notification was tapped while the app was open.
    navigator.serviceWorker.addEventListener("message", (event) => {
      if (event.data?.route) emit("main:navigate", event.data.route);
    });
  }
  const isIphone = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const installed = window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;

  const subscription = async () => (await worker)?.pushManager.getSubscription() ?? null;
  const pushState = async (): Promise<PushState> => {
    if (!supported) return isIphone && !installed ? "needs-install" : "unsupported";
    if (Notification.permission === "denied") return "blocked";
    return Notification.permission === "granted" && (await subscription()) ? "on" : "off";
  };
  const keyBytes = Uint8Array.from(atob(pushKey.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const subscribe = async () => {
    const registration = await worker;
    if (!registration) return false;
    await navigator.serviceWorker.ready;
    const options = { userVisibleOnly: true, applicationServerKey: keyBytes };
    const made = await registration.pushManager.subscribe(options).catch(async () => {
      // One made for another key, when the server was set up anew.
      await (await registration.pushManager.getSubscription())?.unsubscribe();
      return registration.pushManager.subscribe(options);
    });
    const response = await post("/api/push/on", { subscription: made.toJSON() });
    return response.ok && (await response.json()).ok;
  };
  // Told again on each visit, in case the server lost track of this device.
  void pushState()
    .then((state) => (state === "on" ? subscribe() : null))
    .catch(() => {});

  const web: WebExtras = {
    connected,
    async signOut() {
      const device = await subscription().catch(() => null);
      if (device) {
        await post("/api/push/off", { endpoint: device.endpoint }).catch(() => {});
        await device.unsubscribe().catch(() => {});
      }
      await post("/api/sign-out", {});
      source?.close();
      emit("web:signed-out");
    },
    pushState,
    async turnPushOn() {
      if (!supported) return pushState();
      if ((await Notification.requestPermission()) !== "granted") return pushState();
      try {
        if (!(await subscribe())) return "off";
      } catch {
        notice({ text: "This browser couldn't turn notifications on. Try again." });
        return "off";
      }
      return "on";
    },
    async turnPushOff() {
      const device = await subscription();
      if (device) {
        await post("/api/push/off", { endpoint: device.endpoint });
        await device.unsubscribe();
      }
      return pushState();
    },
    async testPush() {
      const response = await post("/api/push/test", {});
      return response.ok && (await response.json()).ok;
    },
  };

  const api = {
    ...calls,
    goBrief,
    async mcpSignIn(name: string) {
      const answer = await calls.mcpSignIn(name);
      if (!("redirect" in answer) || typeof answer.redirect !== "string") return answer;
      window.location.assign(answer.redirect);
      // The page is on its way out.
      return new Promise(() => {});
    },
    async copyText(text: string) {
      if (!(await copy(text))) notice({ text: "Ready to copy.", copy: text });
    },
    async openMain(route: Route = {}) {
      emit("main:navigate", route);
    },
    async hidePanel() {},
    async openExternal(url: string) {
      if (!window.open(url, "_blank")) notice({ text: "Ready.", link: linkTo(url) });
    },
    async revealNotebookNote() {
      return false;
    },
    async mcpOpenConfig() {
      return { ok: false };
    },
    on,
    web,
  } as Api;

  return {
    api,
    firstRoute,
    onSignedOut: (listener) => on("web:signed-out", listener),
    onNotice: (listener) => on("web:notice", listener as (payload: never) => void),
  };
}
