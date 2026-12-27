import { useCallback, useEffect, useRef, useState } from "react";
import type { Route } from "../lib/api";
import { readSession, signInWith, startWebApp, type Notice, type WebApp as Running } from "../lib/webApi";
import { MainWindow } from "../main/MainWindow";

/** The passcode, once per device. The browser offers to remember it. */
function SignIn({ onDone }: { onDone: () => void }) {
  const [passcode, setPasscode] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <div className="app-height flex items-center justify-center bg-ink-950 p-6">
      <form
        className="flex w-full max-w-xs flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!passcode.trim() || busy) return;
          setBusy(true);
          void signInWith(passcode).then((error) => {
            setBusy(false);
            setProblem(error);
            if (!error) onDone();
          });
        }}
      >
        <img src="./icon-192.png" alt="" width={56} height={56} className="mx-auto rounded-2xl" />
        <h1 className="text-center text-[17px] font-medium text-ink-100">Assistant</h1>
        {/* For password managers, which want a name to save it under. */}
        <input type="text" name="username" autoComplete="username" value="assistant" readOnly hidden />
        <label className="mt-2 block">
          <span className="field-label">Your passcode</span>
          <input
            className="field w-full"
            type="password"
            name="password"
            autoComplete="current-password"
            autoCapitalize="off"
            autoFocus
            value={passcode}
            onChange={(event) => setPasscode(event.target.value)}
          />
        </label>
        {problem && (
          <p className="text-[12.5px] text-err" role="alert">
            {problem}
          </p>
        )}
        <button className="btn btn-primary w-full justify-center" disabled={!passcode.trim() || busy}>
          {busy ? <span className="spinner" /> : null}
          Continue
        </button>
      </form>
    </div>
  );
}

/** What the browser needs a tap for, or a problem with the connection. */
function NoticeBar({ notice, onClose }: { notice: Notice; onClose: () => void }) {
  useEffect(() => {
    if (notice.link || notice.copy) return;
    const timer = setTimeout(onClose, 6_000);
    return () => clearTimeout(timer);
  }, [notice, onClose]);
  return (
    <div className="web-notice" role="status">
      <span className="min-w-0 flex-1">{notice.text}</span>
      {notice.copy !== undefined && (
        <button className="btn" onClick={() => void navigator.clipboard.writeText(notice.copy!).catch(() => {})}>
          Copy
        </button>
      )}
      {notice.link && (
        <a className="btn btn-primary" href={notice.link.url} target="_blank" rel="noreferrer" onClick={onClose}>
          {notice.link.label}
        </a>
      )}
      <button className="link-btn" aria-label="Close" onClick={onClose}>
        ✕
      </button>
    </div>
  );
}

/** The assistant in a browser: signed out, unreachable, or the same main window as on the Mac. */
export function WebApp() {
  const [state, setState] = useState<"starting" | "signed-out" | "unreachable" | "ready">("starting");
  const [firstRoute, setFirstRoute] = useState<Route | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const running = useRef<Running | null>(null);

  const start = useCallback(() => {
    readSession().then(
      (session) => {
        if (!session) return setState("signed-out");
        if (running.current) return;
        const app = startWebApp({ pushKey: session.pushKey });
        running.current = app;
        window.api = app.api;
        setFirstRoute(app.firstRoute);
        // Signed out, everything on the page belongs to nobody: start clean.
        app.onSignedOut(() => window.location.reload());
        app.onNotice(setNotice);
        setState("ready");
      },
      () => setState("unreachable")
    );
  }, []);
  useEffect(start, [start]);

  if (state === "starting") return <div className="app-height bg-ink-950" />;
  if (state === "signed-out") return <SignIn onDone={start} />;
  if (state === "unreachable") {
    return (
      <div className="app-height flex flex-col items-center justify-center gap-3 bg-ink-950 p-6 text-center">
        <p className="text-[15px] text-ink-100">Can't reach your assistant</p>
        <p className="text-[12.5px] text-ink-400">Check your connection. It may also be restarting after an update.</p>
        <button className="btn" onClick={start}>
          Try again
        </button>
      </div>
    );
  }
  return (
    <>
      <MainWindow firstRoute={firstRoute} />
      {notice && <NoticeBar notice={notice} onClose={() => setNotice(null)} />}
    </>
  );
}
