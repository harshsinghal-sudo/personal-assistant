import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { api, type Chat, type ChatMessage, type LiveTurn, type NoteChange, type SavedNote, type ToolState } from "../lib/api";
import { CardView } from "./Cards";
import { Markdown } from "./Markdown";

type Answer = (cardId: string, response: Record<string, string>) => void;

const STEP_ICON: Record<ToolState, string> = { running: "", done: "✓", failed: "!", declined: "–" };

function Step({ label, state, note }: { label: string; state: ToolState; note?: NoteChange | SavedNote }) {
  return (
    <div className={`step step-${state}`}>
      {state === "running" ? <span className="spinner" /> : <span className="step-icon">{STEP_ICON[state]}</span>}
      <span className="truncate">{label}</span>
      {state === "declined" && <span className="text-ink-400">· declined</span>}
      {state === "failed" && <span className="text-ink-400">· failed</span>}
      {note && <UndoNote note={note} />}
    </div>
  );
}

/** Undo for something the assistant just kept, closed or forgot. */
function UndoNote({ note }: { note: NoteChange | SavedNote }) {
  const [state, setState] = useState<"ready" | "busy" | "undone" | "failed">("ready");
  if (state === "undone") return <span className="text-ink-400">· undone</span>;
  if (state === "failed") return <span className="text-ink-400">· couldn't undo</span>;
  return (
    <button
      className="link-btn shrink-0 text-[12px]"
      disabled={state === "busy"}
      onClick={() => {
        setState("busy");
        void api()
          .undoNote(note)
          .then((result) => setState(result.ok ? "undone" : "failed"));
      }}
    >
      Undo
    </button>
  );
}

const LONG_MESSAGE_CHARS = 1_200;

/** A pasted transcript is folded to its end, where the request usually is. */
function UserBubble({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > LONG_MESSAGE_CHARS;
  return (
    <div className="flex justify-end">
      <div className="user-bubble select-text">
        {long && (
          <button className="link-btn mb-1 block text-[12px]" onClick={() => setOpen((value) => !value)}>
            {open ? "Show less" : `Show all ${text.length.toLocaleString()} characters`}
          </button>
        )}
        {long && !open ? `…${text.slice(-400)}` : text}
      </div>
    </div>
  );
}

function SavedReply({ message }: { message: ChatMessage }) {
  return (
    <div className="flex flex-col gap-1.5">
      {message.steps
        .filter((step) => !step.late)
        .map(({ label, state, note }, index) => (
          <Step key={index} label={label} state={state} note={note} />
        ))}
      {message.status === "error" ? (
        <p className="error-text">{message.text}</p>
      ) : (
        message.text && <Markdown text={message.text} />
      )}
      {message.status === "stopped" && <p className="text-[12px] text-ink-400">Stopped</p>}
      {message.steps
        .filter((step) => step.late)
        .map(({ label, state, note }, index) => (
          <Step key={`late-${index}`} label={label} state={state} note={note} />
        ))}
    </div>
  );
}

function LiveReply({ turn, onAnswer }: { turn: LiveTurn; onAnswer: Answer }) {
  const thinking = turn.status === "running" && !turn.parts.some((p) => p.type === "text" || p.type === "tool");
  return (
    <div className="flex flex-col gap-1.5">
      {turn.parts.map((part, index) => {
        if (part.type === "text") return <Markdown key={index} text={part.text} />;
        if (part.type === "tool") return <Step key={part.id} label={part.label} state={part.state} note={part.note} />;
        return <CardView key={part.card.id} card={part.card} onAnswer={onAnswer} />;
      })}
      {thinking && <p className="thinking">Thinking…</p>}
      {turn.status === "stopped" && <p className="text-[12px] text-ink-400">Stopped</p>}
      {turn.status === "error" && turn.error && <p className="error-text">{turn.error}</p>}
    </div>
  );
}

/** Saved messages, then the turns still running (or just ended and not yet reloaded). */
export function Conversation({
  chat,
  chatId,
  turns,
  onAnswer,
  empty,
}: {
  chat: Chat | null;
  chatId: string | null;
  turns: LiveTurn[];
  onAnswer: Answer;
  empty?: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const saved = new Set(chat?.messages.map((m) => m.id));
  const live = turns.filter(
    (t) => chatId && t.chatId === chatId && !(t.saved && saved.has(t.saved.assistantMessageId))
  );
  const messages = chat?.messages ?? [];
  const signature = JSON.stringify([messages.length, live.map((t) => [t.status, t.parts.length, t.parts.at(-1)])]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [signature]);

  const nothing = messages.length === 0 && live.length === 0;
  return (
    <div
      ref={scroller}
      className="conversation"
      onScroll={(event) => {
        const el = event.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}
    >
      {nothing && empty}
      <div className="flex flex-col gap-4">
        {messages.map((message) =>
          message.role === "user" ? (
            <UserBubble key={message.id} text={message.text} />
          ) : (
            <SavedReply key={message.id} message={message} />
          )
        )}
        {live.map((turn) => (
          <div key={turn.id} className="flex flex-col gap-4">
            <UserBubble text={turn.user.text} />
            <LiveReply turn={turn} onAnswer={onAnswer} />
          </div>
        ))}
      </div>
    </div>
  );
}
