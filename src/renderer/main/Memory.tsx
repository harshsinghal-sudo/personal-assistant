import { useEffect, useState } from "react";
import { api, homeName, type Area, type Habit, type Learned, type MemoryHit, type MemoryOverview, type Note } from "../lib/api";
import { useMemory } from "../lib/hooks";
import { day } from "../lib/time";

// Memory (PRD Phase 3 → Memory): everything the assistant keeps, in layers the user can
// read, correct and delete. What it knows about them, what it has learned about what
// matters to them, and what happened. (What they're carrying is on the For you page.)

const FACT_SOURCE: Record<Note["source"], string> = {
  said: "you told me",
  added: "you added it",
  suggested: "you accepted it",
  learned: "from a chat",
};

const HIT_LABEL: Record<string, string> = { fact: "Fact", "past chat": "Past chat", moment: "Happened", "on their plate": "On your plate" };

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function Block({ title, note, children }: { title: string; note?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="page-head">{title}</h2>
      {note && <p className="mb-2 mt-0.5 text-[12px] leading-relaxed text-ink-400">{note}</p>}
      {children}
    </section>
  );
}

function Search() {
  const [text, setText] = useState("");
  const [hits, setHits] = useState<MemoryHit[] | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const query = text.trim();
    if (query.length < 2) {
      setHits(null);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      setBusy(true);
      void api()
        .searchMemory(query)
        .then((found) => alive && setHits(found))
        .finally(() => alive && setBusy(false));
    }, 350);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [text]);
  return (
    <div>
      <div className="relative">
        <input
          className="field w-full"
          placeholder="Search everything I remember, in your own words"
          aria-label="Search memory"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        {busy && <span className="spinner absolute right-3 top-2.5" />}
      </div>
      {hits && (
        <div className="list-box mt-2">
          {hits.length === 0 && <p className="px-3 py-2 text-[12.5px] text-ink-400">Nothing about that yet.</p>}
          {hits.map((hit, index) => (
            <div key={index} className="line-item items-start">
              <div className="min-w-0 flex-1">
                <p className="select-text whitespace-pre-line text-[13px] leading-relaxed text-ink-200">
                  {hit.text.length > 360 ? `${hit.text.slice(0, 360)}…` : hit.text}
                </p>
                <p className="mt-0.5 text-[11.5px] text-ink-400">
                  {[HIT_LABEL[hit.what] ?? hit.what, day(Date.parse(`${hit.when}T00:00`)), hit.status, hit.private ? "Personal" : null, hit.loose ? "Loose match" : null].filter(Boolean).join(" · ")}
                </p>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function AreaTag({ area, onChange }: { area: Area; onChange: (area: Area) => void }) {
  const personal = area === "personal";
  return (
    <button
      className={`tag ${personal ? "tag-personal" : ""}`}
      title={personal ? "Personal: never used in a message I draft for you. Click to make it work." : "Work. Click to make it personal, so it never goes into a message I draft."}
      onClick={() => onChange(personal ? "work" : "personal")}
    >
      {personal ? "Personal" : "Work"}
    </button>
  );
}

function Facts({ facts }: { facts: Note[] }) {
  const [text, setText] = useState("");
  const [area, setArea] = useState<Area>("work");
  const [error, setError] = useState<string | null>(null);
  const add = async () => {
    if (!text.trim()) return;
    const result = await api().addNote({ text, area });
    setError(result.ok ? null : result.error);
    if (result.ok) setText("");
  };
  return (
    <Block
      title="What I know about you"
      note="Lasting facts and preferences. I read these before every answer. Personal ones never go into a message I draft for someone else."
    >
      <div className="list-box">
        {facts.length === 0 && (
          <p className="px-3 py-2 text-[12.5px] text-ink-400">Nothing yet. Tell me things as they come up: “Priya is my manager”, “I leave by 7 on Tuesdays”.</p>
        )}
        {facts.map((fact) => (
          <div key={fact.id} className="line-item group">
            <div className="min-w-0 flex-1">
              <p className="select-text text-[13px] text-ink-200">{fact.text}</p>
              <p className="text-[11.5px] text-ink-400">
                {FACT_SOURCE[fact.source]} · {day(fact.createdAt)}
                {fact.expiresAt ? ` · until ${day(fact.expiresAt)}` : ""}
              </p>
            </div>
            <button className="ghost-btn on-hover" onClick={() => void api().removeNote(fact.id)}>
              Delete
            </button>
            <AreaTag area={fact.area} onChange={(next) => void api().setNoteArea({ id: fact.id, area: next })} />
          </div>
        ))}
        <div className="flex flex-wrap gap-2 px-3 py-2">
          <input
            className="field flex-1 basis-full wide:basis-0"
            placeholder="Add something I should know"
            value={text}
            maxLength={300}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => event.key === "Enter" && void add()}
          />
          <select className="field w-28" aria-label="Work or personal" value={area} onChange={(event) => setArea(event.target.value as Area)}>
            <option value="work">Work</option>
            <option value="personal">Personal</option>
          </select>
          <button className="btn" disabled={!text.trim()} onClick={() => void add()}>
            Add
          </button>
        </div>
        {error && <p className="px-3 pb-2 text-[12px] text-err">{error}</p>}
      </div>
    </Block>
  );
}

function Habits({ label, habits, effect, kind }: { label: string; habits: Habit[]; effect: "show" | "hide"; kind: "person" | "place" }) {
  if (!habits.length) return null;
  return (
    <div className="line-item items-start max-wide:flex-col max-wide:gap-1">
      <p className="shrink-0 pt-0.5 wide:w-40 text-[12.5px] text-ink-300">{label}</p>
      <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
        {habits.map((habit) => (
          <button
            key={habit.id}
            className="chip"
            title={`You answered ${habit.answered} of ${habit.asked}. Click to ${effect === "show" ? "always show what they ask" : "keep them under Can wait"}.`}
            onClick={() => void api().setRule({ effect, kind, value: habit.id, name: habit.name })}
          >
            {habit.name} <span className="text-ink-400">{habit.answered}/{habit.asked}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** How strict it's being, and why. Said only once there's enough to go on. */
function strictnessLine({ rate, asked }: Learned["usual"]): string | null {
  if (asked < 20) return null;
  const share = `You answer about ${Math.max(1, Math.round(rate * 10))} in 10 of the messages that reach you`;
  if (rate < 0.3) return `${share}, so I'm strict about what makes your list.`;
  return rate > 0.5 ? `${share}, so I let a little more onto your list.` : `${share}.`;
}

function Matters({ learned }: { learned: Learned }) {
  const { record, history, people, places, rules } = learned;
  const strictness = strictnessLine(learned.usual);
  const known = people.often.length + people.rarely.length + places.often.length + places.rarely.length > 0;
  return (
    <Block
      title="What I've learned about what matters to you"
      note={
        <>
          I learn from who you answer and from “Not important” and “This matters”. I keep counts and scores, never the messages.{" "}
          {learned.learning
            ? "Reading the last month of your Slack now to see who you answer. It takes a few minutes."
            : history?.status === "done"
              ? `Started from ${count(history.messages, "message")} over the last month.`
              : ""}
        </>
      }
    >
      <div className="list-box">
        {!known && !strictness && <p className="px-3 py-2 text-[12.5px] text-ink-400">Nothing sure enough to show yet.</p>}
        {strictness && <p className="line-item text-[12.5px] text-ink-300">{strictness}</p>}
        <Habits label="You usually answer" habits={people.often} effect="show" kind="person" />
        <Habits label="You rarely answer" habits={people.rarely} effect="hide" kind="person" />
        <Habits label="You usually answer in" habits={places.often} effect="show" kind="place" />
        <Habits label="You rarely answer in" habits={places.rarely} effect="hide" kind="place" />
        {rules.map((rule) => (
          <div key={rule.id} className="line-item">
            <p className="min-w-0 flex-1 text-[13px] text-ink-200">
              {rule.effect === "show" ? `Always show what ${rule.name} asks` : `Less from ${rule.name}`}
              <span className="text-ink-400"> · your rule</span>
            </p>
            <button className="ghost-btn" onClick={() => void api().removeRule(rule.id)}>
              Remove
            </button>
          </div>
        ))}
        {record.shown + record.held > 0 && (
          <div className="line-item">
            <p className="min-w-0 flex-1 text-[12.5px] leading-relaxed text-ink-300">
              Last two weeks: I showed you {count(record.shown, "thing")} and you acted on {record.acted}. I held back {record.held}, and you answered {record.missed} of
              those yourself.
            </p>
          </div>
        )}
        <div className="line-item">
          <p className="min-w-0 flex-1 text-[12.5px] text-ink-400">Got it wrong? I can forget this and learn again from the last month. Your rules stay.</p>
          <button
            className="ghost-btn"
            disabled={learned.learning}
            onClick={() => {
              if (window.confirm("Forget what I've learned about what matters to you, and start again from the last month?")) void api().relearnImportance();
            }}
          >
            Start over
          </button>
        </div>
      </div>
    </Block>
  );
}

function Past({ memory }: { memory: MemoryOverview }) {
  const [all, setAll] = useState(false);
  const shown = all ? memory.moments : memory.moments.slice(0, 8);
  return (
    <Block
      title="What happened"
      note={`Decisions and events worth keeping, in my own words. I can also look through ${count(memory.stats.chats, "past exchange")} from our chats. Other people's messages stay in Slack and Gmail.`}
    >
      <div className="list-box">
        {memory.moments.length === 0 && <p className="px-3 py-2 text-[12.5px] text-ink-400">Nothing yet. When you tell me about a decision, I'll keep it with its date.</p>}
        {shown.map((moment) => (
          <div key={moment.id} className="line-item group">
            <div className="min-w-0 flex-1">
              <p className="select-text text-[13px] leading-relaxed text-ink-200">{moment.text}</p>
              <p className="text-[11.5px] text-ink-400">
                {day(moment.at)}
                {moment.area === "personal" ? " · Personal" : ""}
              </p>
            </div>
            <button className="ghost-btn on-hover" onClick={() => void api().removeMoment(moment.id)}>
              Delete
            </button>
          </div>
        ))}
        {memory.moments.length > shown.length && (
          <button className="ghost-btn m-2" onClick={() => setAll(true)}>
            Show all {memory.moments.length}
          </button>
        )}
      </div>
    </Block>
  );
}

function Forget({ memory }: { memory: MemoryOverview }) {
  const ask = (question: string, what: "facts" | "past" | "everything") => {
    if (window.confirm(question)) void api().forgetMemory(what);
  };
  return (
    <Block title="Forget" note={`This deletes it from ${homeName()} and can't be undone. Your chats stay in the chat list until you delete them there.`}>
      <div className="flex flex-wrap gap-2">
        <button className="btn" disabled={!memory.stats.facts} onClick={() => ask("Forget every fact about you?", "facts")}>
          Facts about me
        </button>
        <button className="btn" disabled={!memory.stats.chats && !memory.stats.moments} onClick={() => ask("Forget everything that happened, and what was said in past chats?", "past")}>
          What happened
        </button>
        <button
          className="btn"
          disabled={!memory.directory.people && !memory.directory.channels}
          title="Names and ids only, so it can find them again without searching"
          onClick={() => {
            if (window.confirm("Clear the people and channels it has seen in Slack? It fills again as it uses Slack.")) void api().clearDirectory();
          }}
        >
          Names seen in Slack ({count(memory.directory.people, "person", "people")}, {count(memory.directory.channels, "channel")})
        </button>
        <button
          className="btn btn-danger"
          onClick={() => ask("Forget everything: facts, what happened, what's on your plate, what I've learned and your rules?", "everything")}
        >
          Everything
        </button>
      </div>
    </Block>
  );
}

export function MemoryPage() {
  const memory = useMemory();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="drag flex h-12 shrink-0 items-center gap-3 border-b border-ink-800 px-4 wide:px-5">
        <h1 className="shrink-0 text-[13px] font-medium text-ink-200">Memory</h1>
        <span className="min-w-0 truncate text-[12px] text-ink-400">Everything I keep about you. It's on {homeName()}, and yours to change.</span>
      </header>
      {memory && (
        <div className="flex-1 overflow-y-auto">
          <div className="mx-auto flex max-w-3xl flex-col gap-6 p-4 wide:p-5">
            <Search />
            <Facts facts={memory.facts} />
            {memory.learned && <Matters learned={memory.learned} />}
            <Past memory={memory} />
            <Forget memory={memory} />
          </div>
        </div>
      )}
    </div>
  );
}
