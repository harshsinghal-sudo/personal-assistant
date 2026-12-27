import { api, homeName, type AwakeSourceState, type Settings as SettingsValues } from "../lib/api";
import { useAwakeState, useNow } from "../lib/hooks";
import { Row, Section, Status, Toggle } from "../components/SettingsParts";

const EVERY = [2, 3, 5, 10, 15];
const AT_ONCE = [3, 5, 7, 10];
const INTERRUPTS = [0, 1, 2, 3, 5, 10];
const MORNING = ["off", "08:00", "08:30", "09:00", "09:30", "10:00", "10:30", "11:00"];

function morningLabel(value: string): string {
  if (value === "off") return "Off";
  const [h, m] = value.split(":").map(Number);
  return new Date(2000, 0, 1, h, m).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function sourceHint(source: AwakeSourceState | undefined, now: number, idle: string) {
  if (!source) return idle;
  if (source.error) return <span className="text-err">{source.error}</span>;
  const minutes = source.lastOk ? Math.round((now - source.lastOk) / 60_000) : null;
  const when = minutes === null ? "" : minutes < 1 ? "Checked just now" : `Checked ${minutes} min ago`;
  return [when, source.note].filter(Boolean).join(". ") || idle;
}

/** Settings → Awake mode (PRD Phase 2). */
export function AwakeSection({
  settings,
  save,
}: {
  settings: SettingsValues;
  save: (patch: Partial<SettingsValues>) => Promise<string | null>;
}) {
  const awake = useAwakeState();
  const now = useNow(15_000);
  const send = awake?.slackSend;

  return (
    <Section
      title="Awake mode"
      note={`${api().web ? "Day and night" : "While your Mac is awake"}, I watch Slack, Gmail and your calendar, work out what matters to you, and keep a short list of it in For you with the next step drafted. Nothing is sent until you press its button.`}
    >
      <Row
        label="Watch for what needs me"
        hint={
          awake?.modelError ? (
            <span className="text-err">{awake.modelError}</span>
          ) : awake?.checking ? (
            "Checking now…"
          ) : awake?.lastCheck ? (
            `Last checked ${Math.max(0, Math.round((now - awake.lastCheck) / 60_000))} min ago.`
          ) : settings.awake ? (
            "First check in a moment."
          ) : (
            "Off. Reminders you set still come due."
          )
        }
      >
        <button className="btn" disabled={!settings.awake || awake?.checking} onClick={() => void api().awakeCheckNow()}>
          Check now
        </button>
        <Toggle checked={settings.awake} onChange={(value) => void save({ awake: value })} />
      </Row>
      {settings.awake && (
        <>
          <Row label="Check every" hint="Gmail at most every 5 minutes, your calendar every 30.">
            <select
              className="field w-28"
              value={settings.awakeEveryMinutes}
              onChange={(event) => void save({ awakeEveryMinutes: Number(event.target.value) })}
            >
              {EVERY.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {minutes} minutes
                </option>
              ))}
            </select>
          </Row>
          <Row label="Slack mentions and DMs" hint={sourceHint(awake?.sources.slack, now, "Messages that mention you, and your DMs and group DMs.")}>
            <Toggle checked={settings.watchSlack} onChange={(value) => void save({ watchSlack: value })} />
          </Row>
          <Row label="Gmail inbox" hint={sourceHint(awake?.sources.gmail, now, "New mail in your inbox, without promotions, social, forums and updates.")}>
            <Toggle checked={settings.watchGmail} onChange={(value) => void save({ watchGmail: value })} />
          </Row>
          <Row label="Google Calendar" hint={sourceHint(awake?.sources.calendar, now, "Invitations waiting for you, and what to have ready before a meeting when there's something.")}>
            <Toggle checked={settings.watchCalendar} onChange={(value) => void save({ watchCalendar: value })} />
          </Row>
          <Row label="Show at once" hint="How many cards What matters now may hold. The rest queue behind them and move up.">
            <select className="field w-28" value={settings.attentionMax} onChange={(event) => void save({ attentionMax: Number(event.target.value) })}>
              {[...new Set([...AT_ONCE, settings.attentionMax])].sort((a, b) => a - b).map((count) => (
                <option key={count} value={count}>
                  {count} cards
                </option>
              ))}
            </select>
          </Row>
          <Row label="Morning brief" hint="Work days: what to do first, today's meetings, and what's on your plate.">
            <select className="field w-28" value={settings.morningBrief} onChange={(event) => void save({ morningBrief: event.target.value })}>
              {MORNING.map((value) => (
                <option key={value} value={value}>
                  {morningLabel(value)}
                </option>
              ))}
            </select>
          </Row>
          <Row
            label="Notifications"
            hint={`Reminders you set, the morning brief, and what can't wait.${api().web ? "" : " Pause them from the menu-bar icon."}`}
          >
            {api().web && settings.notify && !awake?.alertsPausedUntil && (
              <button className="btn" onClick={() => void api().awakePauseAlerts(60 * 60_000)}>
                Pause 1 hour
              </button>
            )}
            <Toggle checked={settings.notify} onChange={(value) => void save({ notify: value })} />
          </Row>
          {settings.notify && (
            <Row label="Interrupt me for what can't wait" hint="At most this many times a day. Everything else waits in For you until you look.">
              <select className="field w-28" value={settings.interruptsPerDay} onChange={(event) => void save({ interruptsPerDay: Number(event.target.value) })}>
                {[...new Set([...INTERRUPTS, settings.interruptsPerDay])].sort((a, b) => a - b).map((count) => (
                  <option key={count} value={count}>
                    {count === 0 ? "Never" : count === 1 ? "Once" : `${count} times`}
                  </option>
                ))}
              </select>
            </Row>
          )}
        </>
      )}
      <Row
        label="Send Slack replies"
        hint={
          !settings.slackSend ? (
            "Off: a reply's button copies it and opens the thread in Slack for you to paste."
          ) : send?.granted ? (
            "On: a reply's button posts it as you, in the thread or DM it came from. Each one waits for your press."
          ) : (
            <>
              Slack hasn't given this permission yet. 1. If you use your own Slack app: at{" "}
              <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer">
                api.slack.com/apps
              </a>{" "}
              → your app → OAuth &amp; Permissions → User Token Scopes, add <code>chat:write</code>. 2. In Tool servers below,
              disconnect Slack and connect it again.
            </>
          )
        }
      >
        {settings.slackSend && <Status ok={send?.granted ?? null}>{send?.granted ? "Allowed" : "Not yet"}</Status>}
        <Toggle checked={settings.slackSend} onChange={(value) => void save({ slackSend: value })} />
      </Row>
    </Section>
  );
}

/** Settings → Memory: what it may keep by itself. What it has kept is on the Memory page. */
export function MemorySettings({
  settings,
  save,
}: {
  settings: SettingsValues;
  save: (patch: Partial<SettingsValues>) => Promise<string | null>;
}) {
  return (
    <Section title="Memory" note={`Everything it keeps is on ${homeName()}, and on the Memory page, where you can change or delete it.`}>
      <Row label="Learn from our chats" hint="Keeps lasting facts, decisions and things you take on from what you tell it. Each shows under the reply, with Undo.">
        <Toggle checked={settings.learnFromChats} onChange={(value) => void save({ learnFromChats: value })} />
      </Row>
      <Row label="Notice what I promise in Slack" hint="Reads the messages you send for promises and things you're waiting on, and puts them on your plate.">
        <Toggle checked={settings.trackPromises} onChange={(value) => void save({ trackPromises: value })} />
      </Row>
      <div>
        <button className="btn" onClick={() => void api().openMain({ page: "memory" })}>
          Open Memory
        </button>
      </div>
    </Section>
  );
}
