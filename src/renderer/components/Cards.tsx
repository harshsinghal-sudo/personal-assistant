import { useState } from "react";
import type { ApprovalCard, Card, QuestionCard } from "../lib/api";

type Answer = (cardId: string, response: Record<string, string>) => void;

const SETTLED: Record<string, string> = {
  approved: "Approved",
  denied: "Declined",
  cancelled: "Cancelled",
  answered: "Answered",
};

function ApprovalCardView({ card, onAnswer }: { card: ApprovalCard; onAnswer: Answer }) {
  const pending = card.state === "pending";
  const args = JSON.stringify(card.args, null, 2);
  return (
    <div className={`card ${pending ? "card-pending" : ""}`}>
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-[13px] font-medium text-ink-100">
          {card.title ?? (
            <>
              Allow <span className="text-accent">{card.server}</span> to run <span className="font-mono">{card.tool}</span>?
            </>
          )}
        </p>
        {!pending && <span className="badge">{SETTLED[card.state]}</span>}
      </div>
      {card.preview && <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-ink-950 p-2 text-[11.5px] text-ink-300 select-text">{card.preview}</pre>}
      {args !== "{}" && <pre className="mt-2 max-h-40 overflow-auto rounded-md bg-ink-950 p-2 text-[11.5px] text-ink-300 select-text">{args}</pre>}
      {pending && (
        <div className="mt-3 flex justify-end gap-2">
          <button className="btn" onClick={() => onAnswer(card.id, { decision: "deny" })}>
            Decline
          </button>
          <button className="btn btn-primary" onClick={() => onAnswer(card.id, { decision: "approve" })}>
            Approve
          </button>
        </div>
      )}
    </div>
  );
}

function QuestionCardView({ card, onAnswer }: { card: QuestionCard; onAnswer: Answer }) {
  const [text, setText] = useState("");
  const pending = card.state === "pending";
  const send = (answer: string) => answer.trim() && onAnswer(card.id, { answer: answer.trim() });
  return (
    <div className={`card ${pending ? "card-pending" : ""}`}>
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-[13px] font-medium text-ink-100">{card.question}</p>
        {!pending && <span className="badge">{SETTLED[card.state]}</span>}
      </div>
      {!pending && card.answer && <p className="mt-1 text-[12.5px] text-ink-300">You said: {card.answer}</p>}
      {pending && (
        <>
          {card.options.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {card.options.map((option) => (
                <button key={option} className="btn btn-chip" onClick={() => send(option)}>
                  {option}
                </button>
              ))}
            </div>
          )}
          <form
            className="mt-2 flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              send(text);
            }}
          >
            <input
              className="field flex-1"
              placeholder="Type an answer, or just say it"
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
            <button className="btn" type="button" onClick={() => onAnswer(card.id, { decision: "dismiss" })}>
              Skip
            </button>
          </form>
        </>
      )}
    </div>
  );
}

export function CardView({ card, onAnswer }: { card: Card; onAnswer: Answer }) {
  return card.kind === "approval" ? (
    <ApprovalCardView card={card} onAnswer={onAnswer} />
  ) : (
    <QuestionCardView card={card} onAnswer={onAnswer} />
  );
}
