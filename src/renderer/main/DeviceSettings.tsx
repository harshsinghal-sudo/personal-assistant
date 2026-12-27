import { useEffect, useState } from "react";
import { api, type PushState } from "../lib/api";
import { Row, Section, Toggle } from "../components/SettingsParts";

const PUSH_HINT: Record<PushState, string> = {
  on: "On. They come even when the app is closed.",
  off: "Off on this device. The browser asks you once.",
  blocked: "Blocked for this site. Allow notifications in the browser's or phone's settings, then come back.",
  "needs-install": "On an iPhone, add the app to your Home Screen first: Share → Add to Home Screen. Open it from there and come back here.",
  unsupported: "This browser can't show them.",
};

/** Settings → This device: what each phone or browser decides for itself. */
export function DeviceSection({ notify }: { notify: boolean }) {
  const web = api().web!;
  const [push, setPush] = useState<PushState | null>(null);
  const [tested, setTested] = useState<boolean | null>(null);
  useEffect(() => {
    void web.pushState().then(setPush);
  }, [web]);

  const hint =
    push === "on" && !notify
      ? "On here, but Notifications is off in Awake mode below, so none are sent."
      : tested === false
        ? "The test didn't go through. Turn this off and on again."
        : push && PUSH_HINT[push];

  return (
    <Section title="This device">
      <Row label="Notifications here" hint={hint}>
        {push === "on" && (
          <button className="btn" onClick={() => void web.testPush().then(setTested, () => setTested(false))}>
            {tested ? "Sent" : "Send a test"}
          </button>
        )}
        {(push === "on" || push === "off") && (
          <Toggle
            checked={push === "on"}
            onChange={(value) => {
              setTested(null);
              void (value ? web.turnPushOn() : web.turnPushOff()).then(setPush, () => {});
            }}
          />
        )}
      </Row>
      <Row label="Signed in" hint="With your passcode, for six months. Signing out leaves your data on the server.">
        <button className="btn" onClick={() => void web.signOut().catch(() => {})}>
          Sign out
        </button>
      </Row>
    </Section>
  );
}
