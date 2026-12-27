import { useEffect, useRef, useState } from "react";
import { api, type AwakeState, type Brief, type Matter, type RankingAnswer, type RuleTarget, type Urgency } from "../lib/api";
import { useAwakeState, useForYou, useNow } from "../lib/hooks";
import { ago, at, clock, daysUntil } from "../lib/time";
import { Markdown } from "../components/Markdown";

// For you (PRD Phase 3 → Importance): a short list of what matters now, most pressing
// first. Each is one line until it's opened, and the first one is open, with its next step
// ready. Then what the user is carrying, and what can wait. "Not important" and "This
// matters" are how it learns.

const SOURCE_LABEL: Record<Brief["source"], string> = {
  slack: "Slack",
  gmail: "Gmail",
  calendar: "Calendar",
  followup: "Follow-up",
  reminder: "Reminder",
  plate: "On your plate",
  digest: "Morning brief",
};

const URGENCY_LABEL: Partial<Record<Urgency, string>> = { now: "Now", today: "Today" };

function goHint(brief: Brief, awake: AwakeState | null): string {
  const proposal = brief.proposal;
  if (!proposal) return "";
  if (proposal.kind === "email_draft") return "Saves this as a reply draft in Gmail and opens it, for you to press Send.";
  if (proposal.kind === "open") return "";
  if (awake?.slackSend.granted && awake.slackSend.wanted) {
    return brief.ref?.isDm && !brief.ref?.threadTs ? "Posts this as you in the DM." : "Posts this as you in the thread.";
  }
  return "Copies this and opens the thread in Slack for you to paste. Turn on Send Slack replies in Settings to post directly.";
}

/** What the user just told it about a ranking, and what else they could say. */
type Feedback = { id: number; title: string; up: boolean; effect: RankingAnswer["effect"]; offer: RuleTarget[]; said?: string };

function noted({ title, up, effect }: Feedback): string {
  const what = `“${title.length > 60 ? `${title.slice(0, 58)}…` : title}”`;
  if (effect === "learned") return `Noted. I'll rank things like ${what} ${up ? "higher" : "lower"}.`;
  if (up) return `${what} is back on the list.`;
  return effect === "plate" ? `Taken off your plate: ${what}.` : `Put away: ${what}. I won't bring it up again.`;
}

function OpenLink({ brief }: { brief: Brief }) {
  if (!brief.link) return null;
  return (
    <a className="shrink-0" href={brief.link} target="_blank" rel="noreferrer" onClick={() => void api().touchedBrief(brief.id)}>
      Open ↗
    </a>
  );
}

/** "Slack · Meera Nair · #payouts", without saying the same thing twice. */
function fromWhere(brief: Brief): string {
  const place = brief.place === "Email" || brief.place === brief.who ? null : brief.place;
  return [SOURCE_LABEL[brief.source], brief.who, place].filter(Boolean).join(" · ");
}

function BriefCard({
  brief,
  awake,
  expanded = true,
  highlight = false,
  onToggle = () => {},
  onFeedback,
}: {
  brief: Brief;
  awake: AwakeState | null;
  /** Closed, it's a title and a line; what the user typed in it stays. */
  expanded?: boolean;
  highlight?: boolean;
  onToggle?: () => void;
  onFeedback: (feedback: Feedback) => void;
}) {
  const now = useNow();
  const [text, setText] = useState(brief.proposal?.text ?? "");
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string; link?: string | null } | null>(null);
  const [remindOpen, setRemindOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const open = brief.status === "open";
  const isDigest = brief.source === "digest";
  const options = brief.proposal?.options ?? [];
  const awayLabel = brief.source === "plate" ? "Take off my plate" : "Not important";
  const awayHint =
    brief.source === "slack" || brief.source === "gmail" ? "Puts it away, and teaches me to rank things like it lower" : "Puts it away for good";

  useEffect(() => {
    setText(brief.proposal?.text ?? "");
    setPicked(null);
  }, [brief.id, brief.proposal?.text]);
  useEffect(() => {
    if (highlight) ref.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [highlight]);

  const go = async () => {
    setBusy(true);
    setResult(null);
    const answer = await api().goBrief({ id: brief.id, text: brief.proposal?.kind === "open" ? undefined : text });
    setBusy(false);
    setResult(answer.ok ? { ok: true, text: answer.outcome, link: answer.link } : { ok: false, text: answer.error });
  };
  const snooze = async (until: number) => {
    setRemindOpen(false);
    const answer = await api().snoozeBrief({ id: brief.id, until });
    if (!answer.ok) setResult({ ok: false, text: answer.error ?? "Couldn't set the reminder." });
  };
  const discuss = async () => {
    const answer = await api().discussBrief(brief.id);
    if (!answer.ok) setResult({ ok: false, text: "error" in answer ? answer.error : (answer.message ?? "Couldn't open a chat.") });
  };
  const notImportant = async () => {
    const { ok, effect, offer } = await api().dismissBrief(brief.id);
    if (ok) onFeedback({ id: brief.id, title: brief.title, up: false, effect, offer });
  };

  return (
    <div ref={ref} className={`brief group ${highlight ? "brief-highlight" : ""} ${expanded ? "" : "brief-closed"}`}>
      <div className="flex items-start gap-3 max-wide:flex-col max-wide:gap-1.5">
        <button className="brief-head max-wide:w-full" aria-expanded={expanded} disabled={isDigest} onClick={onToggle}>
          <span className="flex items-baseline gap-2">
            {brief.urgency && !isDigest && URGENCY_LABEL[brief.urgency] && (
              <span className={`urgency urgency-${brief.urgency}`}>{URGENCY_LABEL[brief.urgency]}</span>
            )}
            <span className="text-[14px] font-medium leading-snug text-ink-100">{brief.title || "Something from Slack"}</span>
          </span>
          {!isDigest && (
            <span className="mt-1 block text-[12px] text-ink-400">
              {fromWhere(brief)}
              {brief.reasons.length > 0 && <span className="text-ink-300"> · {brief.reasons.join(" · ")}</span>}
            </span>
          )}
        </button>
        <span className="flex shrink-0 items-end gap-1 pt-0.5 text-[11.5px] text-ink-400 max-wide:w-full max-wide:items-center max-wide:justify-between max-wide:pt-0 wide:flex-col">
          <span className="flex items-center gap-2">
            {brief.source !== "plate" && brief.source !== "calendar" && <span>{ago(brief.eventAt ?? brief.createdAt, now)}</span>}
            <OpenLink brief={brief} />
          </span>
          {!expanded && brief.source !== "reminder" && (
            <button className="quiet-btn on-hover" title={awayHint} onClick={() => void notImportant()}>
              {awayLabel}
            </button>
          )}
        </span>
      </div>
      {expanded && (
        <>
          {isDigest ? (
            <div className="mt-2 text-[13px]">
              <Markdown text={brief.summary} />
            </div>
          ) : (
            <>
              {brief.summary && <p className="mt-2 select-text text-[13px] leading-relaxed text-ink-200">{brief.summary}</p>}
              {brief.why && <p className="mt-1.5 text-[12.5px] text-accent">{brief.why}</p>}
              {brief.status === "preparing" && <p className="thinking mt-1 text-[12.5px]">Looking into it…</p>}
            </>
          )}

          {open && brief.proposal && brief.proposal.kind !== "open" && (
            <div className="proposal">
              {options.length > 0 && (
                <>
                  <p className="text-[11.5px] font-medium text-ink-400">Your call. Pick one to see the reply</p>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {options.map((option) => (
                      <button
                        key={option.label}
                        className={`chip ${picked === option.label ? "chip-on" : ""}`}
                        onClick={() => {
                          setPicked(option.label);
                          setText(option.text);
                        }}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </>
              )}
              {(options.length === 0 || picked) && (
                <>
                  <p className={`text-[11.5px] font-medium text-ink-400 ${picked ? "mt-2.5" : ""}`}>
                    {brief.proposal.kind === "email_draft" ? "Drafted email reply" : "Drafted reply"}. Edit it before you send
                  </p>
                  <textarea
                    className="field mt-1.5 min-h-[72px] w-full text-[13px] leading-relaxed"
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                    rows={Math.min(8, Math.max(3, text.split("\n").length + 1))}
                  />
                  <div className="mt-2 flex items-center gap-3">
                    <button className="btn btn-primary" disabled={busy || !text.trim()} onClick={() => void go()}>
                      {busy ? <span className="spinner" /> : null}
                      {brief.proposal.label ?? "Go"}
                    </button>
                    <span className="text-[11.5px] text-ink-400">{goHint(brief, awake)}</span>
                  </div>
                </>
              )}
            </div>
          )}

          {result && (
            <p className={`mt-2 text-[12px] ${result.ok ? "text-ok" : "text-err"}`}>
              {result.ok ? "✓ " : ""}
              {result.text}
              {result.ok && result.link && (
                <>
                  {" "}
                  <a href={result.link} target="_blank" rel="noreferrer">
                    Open
                  </a>
                </>
              )}
            </p>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            {open && brief.proposal?.kind === "open" && (
              <button className="btn btn-primary" disabled={busy} onClick={() => void go()}>
                {brief.proposal.label ?? "Open"}
              </button>
            )}
            <button className="btn" onClick={() => void discuss()}>
              {isDigest ? "Talk it through" : "Ask about it"}
            </button>
            {!isDigest && (
              <div className="relative">
                <button className="btn" onClick={() => setRemindOpen((value) => !value)}>
                  Remind me
                </button>
                {remindOpen && (
                  <div className="menu">
                    <button onClick={() => void snooze(Date.now() + 60 * 60_000)}>In 1 hour</button>
                    <button onClick={() => void snooze(Date.now() + 3 * 60 * 60_000)}>In 3 hours</button>
                    <button onClick={() => void snooze(at(1, 9, 30))}>Tomorrow 9:30</button>
                  </div>
                )}
              </div>
            )}
            <button className="btn" onClick={() => void api().doneBrief(brief.id)}>
              Done
            </button>
            {!isDigest && brief.source !== "reminder" && (
              <button className="ghost-btn" onClick={() => void notImportant()} title={awayHint}>
                {awayLabel}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** One line: something that can wait, or was put away. */
function Line({ brief, children }: { brief: Brief; children?: React.ReactNode }) {
  return (
    <div className="line-item">
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] text-ink-200">{brief.title || "Something"}</p>
        <p className="truncate text-[11.5px] text-ink-400">
          {[fromWhere(brief), brief.outcome || brief.reasons[0]].filter(Boolean).join(" · ")}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2 text-[11.5px]">
        {children}
        <OpenLink brief={brief} />
      </div>
    </div>
  );
}

const DUE_CHOICES: { label: string; due: () => number | null }[] = [
  { label: "No date", due: () => null },
  { label: "Today", due: () => at(0, 18) },
  { label: "Tomorrow", due: () => at(1, 18) },
  { label: "Friday", due: () => at(daysUntil(5), 18) },
  { label: "Monday", due: () => at(daysUntil(1), 18) },
];

function MatterLine({ matter }: { matter: Matter }) {
  const now = useNow(60_000);
  const done = matter.status === "done";
  const overdue = !done && matter.dueAt !== null && matter.dueAt < now;
  const who =
    matter.kind === "promise" ? `You promised${matter.who ? ` ${matter.who}` : ""}` : matter.kind === "waiting" ? `Waiting on ${matter.who ?? "someone"}` : matter.who;
  return (
    <div className="line-item group">
      <button
        className={`check ${done ? "check-on" : ""}`}
        aria-label={done ? "Put back" : "Done"}
        title={done ? "Put back" : "Done"}
        onClick={() => void (done ? api().reopenPlate(matter.id) : api().donePlate(matter.id))}
      >
        {done ? "✓" : ""}
      </button>
      <div className="min-w-0 flex-1">
        <p className={`truncate text-[13px] ${done ? "text-ink-400 line-through" : "text-ink-200"}`}>{matter.what}</p>
        {(who || matter.dueAt || matter.area === "personal") && (
          <p className="truncate text-[11.5px] text-ink-400">
            {who}
            {matter.dueAt && !done ? (
              <span className={overdue ? "text-err" : ""}>
                {who ? " · " : ""}
                {overdue ? "was due" : "due"} {clock(matter.dueAt)}
              </span>
            ) : null}
            {matter.area === "personal" ? `${who || matter.dueAt ? " · " : ""}Personal` : ""}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2 text-[11.5px]">
        {!done && (
          <button
            className="ghost-btn on-hover"
            title="It isn't something I'm carrying"
            onClick={() => void api().dropPlate(matter.id)}
          >
            Remove
          </button>
        )}
        {matter.link && (
          <a href={matter.link} target="_blank" rel="noreferrer">
            Open ↗
          </a>
        )}
      </div>
    </div>
  );
}

function Plate({ matters }: { matters: Matter[] }) {
  const [what, setWhat] = useState("");
  const [due, setDue] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const add = async () => {
    if (!what.trim()) return;
    const answer = await api().addToPlate({ what, dueAt: DUE_CHOICES[due].due() });
    setError(answer.ok ? null : answer.error);
    if (answer.ok) {
      setWhat("");
      setDue(0);
    }
  };
  return (
    <section>
      <h2 className="page-head">On your plate</h2>
      <div className="list-box">
        {matters.length === 0 && (
          <p className="px-3 py-2 text-[12.5px] text-ink-400">
            Promises you make and things you're waiting on show up here, from Slack and from our chats.
          </p>
        )}
        {matters.map((matter) => (
          <MatterLine key={matter.id} matter={matter} />
        ))}
        <div className="flex flex-wrap gap-2 px-3 py-2">
          <input
            className="field flex-1 basis-full wide:basis-0"
            placeholder="Add something you're carrying, work or personal"
            maxLength={160}
            value={what}
            onChange={(event) => setWhat(event.target.value)}
            onKeyDown={(event) => event.key === "Enter" && void add()}
          />
          <select className="field w-28" aria-label="Due" value={due} onChange={(event) => setDue(Number(event.target.value))}>
            {DUE_CHOICES.map((choice, index) => (
              <option key={choice.label} value={index}>
                {choice.label}
              </option>
            ))}
          </select>
          <button className="btn" disabled={!what.trim()} onClick={() => void add()}>
            Add
          </button>
        </div>
        {error && <p className="px-3 pb-2 text-[12px] text-err">{error}</p>}
      </div>
    </section>
  );
}

/** After "Not important" or "This matters": what it took from that, and a stronger way to say it. */
function FeedbackBar({ feedback, onChange }: { feedback: Feedback; onChange: (next: Feedback | null) => void }) {
  const rule = async (target: RuleTarget) => {
    await api().setRule({ ...target, effect: feedback.up ? "show" : "hide" });
    onChange({
      ...feedback,
      offer: [],
      said: feedback.up
        ? `From now on, what ${target.name} asks always shows here.`
        : `From now on, ${target.name} waits under Can wait. You can change this on the Memory page.`,
    });
  };
  const undo = async () => {
    await api().undoFeedback(feedback.id);
    onChange(null);
  };
  return (
    <div className="feedback" role="status">
      <span className="min-w-0 flex-1">{feedback.said ?? noted(feedback)}</span>
      {feedback.offer.map((target) => (
        <button key={`${target.kind}:${target.value}`} className="chip" onClick={() => void rule(target)}>
          {feedback.up ? `Always show ${target.name}` : `Less from ${target.name}`}
        </button>
      ))}
      {!feedback.said && (
        <button className="link-btn" onClick={() => void undo()}>
          Undo
        </button>
      )}
      <button className="link-btn" aria-label="Close" onClick={() => onChange(null)}>
        ✕
      </button>
    </div>
  );
}

function StatusLine({ awake }: { awake: AwakeState | null }) {
  const now = useNow(15_000);
  if (!awake) return null;
  if (!awake.enabled) return <span>Watching is off.</span>;
  if (awake.checking) return <span>Checking Slack, Gmail and Calendar…</span>;
  return <span>{awake.lastCheck ? `Checked ${ago(awake.lastCheck, now)}` : "First check in a moment"}</span>;
}

/** Problems worth a line at the top: no model key, a source that isn't working. */
function Problems({ awake }: { awake: AwakeState | null }) {
  if (!awake?.enabled) return null;
  const lines: string[] = [];
  if (awake.modelError) lines.push(awake.modelError);
  const names = { slack: "Slack", gmail: "Gmail", calendar: "Calendar" } as const;
  for (const key of ["slack", "gmail", "calendar"] as const) {
    const source = awake.sources[key];
    if (source?.error) lines.push(`${names[key]}: ${source.error}`);
  }
  if (!lines.length) return null;
  return (
    <div className="notice">
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
      <button className="ghost-btn mt-1" onClick={() => void api().openMain({ page: "settings" })}>
        Open Settings
      </button>
    </div>
  );
}

/** A group of lines behind a button. */
function Folded({ title, count, open = false, children }: { title: string; count: number; open?: boolean; children: React.ReactNode }) {
  const [shown, setShown] = useState(open);
  useEffect(() => {
    if (open) setShown(true);
  }, [open]);
  if (!count) return null;
  return (
    <section>
      <button className="page-head page-head-btn" aria-expanded={shown} onClick={() => setShown((value) => !value)}>
        <span className="inline-block w-3 text-ink-400">{shown ? "▾" : "▸"}</span> {title} ({count})
      </button>
      {shown && children}
    </section>
  );
}

export function ForYouPage({ highlight }: { highlight: number | null }) {
  const page = useForYou();
  const awake = useAwakeState();
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  /** The card the user opened; none: the first one. "closed" when they closed it. */
  const [opened, setOpened] = useState<number | "closed" | null>(null);
  useEffect(() => {
    if (highlight) setOpened(highlight);
  }, [highlight]);
  const top = page?.top ?? [];
  const openId = opened === "closed" ? null : (top.find((brief) => brief.id === opened)?.id ?? top[0]?.id ?? null);

  const promote = async (brief: Brief) => {
    const { ok, effect, offer } = await api().promoteBrief(brief.id);
    if (ok) setFeedback({ id: brief.id, title: brief.title, up: true, effect, offer });
  };
  const matters = (brief: Brief) => (
    <button className="quiet-btn" title="Moves it up, and teaches me to rank things like it higher" onClick={() => void promote(brief)}>
      This matters
    </button>
  );
  const waitingCount = page?.waiting.length ?? 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="drag flex h-12 shrink-0 items-center gap-3 border-b border-ink-800 px-4 wide:px-5">
        <h1 className="shrink-0 text-[13px] font-medium text-ink-200">For you</h1>
        <span className="min-w-0 truncate text-[12px] text-ink-400">
          <StatusLine awake={awake} />
          {awake?.alertsPausedUntil ? ` · Alerts paused until ${clock(awake.alertsPausedUntil)}` : ""}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {awake?.alertsPausedUntil ? (
            <button className="ghost-btn" onClick={() => void api().awakePauseAlerts(0)}>
              Resume alerts
            </button>
          ) : null}
          <button className="btn" disabled={awake?.checking} onClick={() => void api().awakeCheckNow()}>
            {awake?.checking ? <span className="spinner" /> : null}
            Check now
          </button>
        </div>
      </header>
      {page && (
        <div className="flex-1 overflow-y-auto">
          <div className="mx-auto flex max-w-3xl flex-col gap-5 p-4 wide:p-5">
            <Problems awake={awake} />
            {feedback && <FeedbackBar feedback={feedback} onChange={setFeedback} />}
            {page.digest && <BriefCard brief={page.digest} awake={awake} highlight={highlight === page.digest.id} onFeedback={setFeedback} />}

            <section className="flex flex-col gap-2">
              <h2 className="page-head">What matters now</h2>
              {top.length === 0 ? (
                <div className="list-box px-4 py-5 text-center">
                  <p className="text-[14px] text-ink-100">Nothing needs you right now</p>
                  <p className="mt-1 text-[12.5px] text-ink-400">
                    {awake?.enabled
                      ? waitingCount
                        ? `I'm watching. ${waitingCount} ${waitingCount === 1 ? "thing" : "things"} came in that can wait, below.`
                        : "I'm watching your Slack mentions and DMs, your Gmail inbox and your calendar."
                      : "Turn on watching in Settings → Awake mode, and I'll bring you what matters."}
                  </p>
                </div>
              ) : (
                top.map((brief) => (
                  <BriefCard
                    key={brief.id}
                    brief={brief}
                    awake={awake}
                    expanded={openId === brief.id}
                    highlight={highlight === brief.id}
                    onToggle={() => setOpened(openId === brief.id ? "closed" : brief.id)}
                    onFeedback={setFeedback}
                  />
                ))
              )}
              {page.next.length > 0 && (
                <div className="mt-1.5">
                  <p className="mb-1.5 text-[12px] text-ink-400">Next, when one of these is done</p>
                  <div className="list-box">
                    {page.next.map((brief) => (
                      <Line key={brief.id} brief={brief}>
                        {matters(brief)}
                      </Line>
                    ))}
                  </div>
                </div>
              )}
            </section>

            <Plate matters={page.plate} />

            <Folded title="Can wait" count={waitingCount} open={page.waiting.some((brief) => brief.id === highlight)}>
              <div className="list-box">
                {page.waiting.map((brief) => (
                  <Line key={brief.id} brief={brief}>
                    {matters(brief)}
                  </Line>
                ))}
              </div>
            </Folded>
            <Folded title="Later" count={page.later.length} open={page.later.some((brief) => brief.id === highlight)}>
              <div className="list-box">
                {page.later.map((brief) => (
                  <Line key={brief.id} brief={{ ...brief, outcome: brief.snoozeUntil ? `Back ${clock(brief.snoozeUntil)}` : brief.outcome }}>
                    <button className="quiet-btn" onClick={() => void api().doneBrief(brief.id)}>
                      Done
                    </button>
                  </Line>
                ))}
              </div>
            </Folded>
            <Folded title="Done today" count={page.done.length}>
              <div className="list-box">
                {page.done.map((brief) => (
                  <Line key={brief.id} brief={brief}>
                    <button className="quiet-btn" onClick={() => void promote(brief)}>
                      Bring back
                    </button>
                  </Line>
                ))}
              </div>
            </Folded>
          </div>
        </div>
      )}
    </div>
  );
}
