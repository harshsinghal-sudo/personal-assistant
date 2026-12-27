import { useCallback, useEffect, useState } from "react";
import { api, type Skill } from "../lib/api";

const ORIGIN: Record<Skill["origin"], string> = { "built-in": "Built in", changed: "Changed by you", own: "Yours" };

const NEW_SKILL = `---
name: draft-reply
description: What it does, and when to use it.
inputs:
  material: The text to work on. Pass "$material".
returns: What it gives back.
effect: none
---

One sentence saying what a good result is.

# How

- The steps and rules.

# Format

What the result looks like.
`;

type Saved = { ok: true } | { ok: false; error: string };

/** One Markdown file, opened to read or change. */
function FileEditor({
  title,
  detail,
  badge,
  text,
  start = text,
  open,
  onToggle,
  onSave,
  removeLabel,
  onRemove,
}: {
  title: string;
  detail: string;
  badge?: string;
  text: string;
  /** What the box starts with, when that isn't saved yet. */
  start?: string;
  open: boolean;
  onToggle: () => void;
  onSave: (text: string) => Promise<Saved>;
  removeLabel?: string;
  onRemove?: () => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(start);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => setDraft(start), [start]);
  const dirty = draft.trim() !== text.trim();
  return (
    <article className="rounded-lg border border-ink-800 p-3">
      <button className="flex w-full items-baseline gap-3 text-left" aria-expanded={open} onClick={onToggle}>
        <span className="min-w-0 flex-1 text-[13px] font-medium text-ink-100">{title}</span>
        {badge && <span className="shrink-0 text-[12px] text-ink-400">{badge}</span>}
      </button>
      <p className="mt-0.5 text-[12px] leading-relaxed text-ink-400">{detail}</p>
      {open && (
        <div className="mt-3">
          <textarea
            className="field file-editor"
            aria-label={`${title}, as Markdown`}
            spellCheck={false}
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              setMessage(null);
            }}
          />
          <div className="mt-2 flex items-center justify-end gap-2">
            {message && <span className={`mr-auto text-[12px] ${message.ok ? "text-ok" : "text-err"}`}>{message.text}</span>}
            {removeLabel && onRemove && (
              <button className="btn" onClick={() => {
                // The server has no Trash to get it back from.
                if (api().web && !window.confirm(`${removeLabel} for “${title}”? Your version is deleted, and this can't be undone.`)) return;
                void onRemove().then((ok) => setMessage(ok ? null : { ok: false, text: "That didn't work. Try again." }));
              }}>
                {removeLabel}
              </button>
            )}
            <button
              className="btn btn-primary"
              disabled={!dirty}
              onClick={() => void onSave(draft).then((result) => setMessage(result.ok ? { ok: true, text: "Saved. It's used from the next message." } : { ok: false, text: result.error }))}
            >
              Save
            </button>
          </div>
        </div>
      )}
    </article>
  );
}

/** The skills and the prompt that picks them, each a Markdown file the user can change. */
export function SkillsPage() {
  const [data, setData] = useState<{ skills: Skill[]; planner: { text: string; changed: boolean } } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(() => void api().listSkills().then(setData), []);
  useEffect(() => {
    load();
    const stops = [api().on("skills:changed", load), api().on("resync", load)];
    return () => stops.forEach((stop) => stop());
  }, [load]);
  const toggle = (name: string) => setOpen((now) => (now === name ? null : name));
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="drag flex h-12 shrink-0 items-center border-b border-ink-800 px-5">
        <h1 className="text-[13px] font-medium text-ink-200">Skills</h1>
      </header>
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-2xl flex-col gap-3 p-6">
          <p className="text-[12px] leading-relaxed text-ink-400">
            Instructions the assistant follows for a kind of task. You can also add one in a chat: say how you want something done and ask to save it as a skill.
          </p>
          {data?.skills.map((skill) => (
            <FileEditor
              key={skill.name}
              title={skill.name}
              detail={skill.description}
              badge={ORIGIN[skill.origin]}
              text={skill.text}
              open={open === skill.name}
              onToggle={() => toggle(skill.name)}
              onSave={(text) => api().saveSkill({ text, name: skill.name })}
              removeLabel={skill.origin === "changed" ? "Restore original" : skill.origin === "own" ? (api().web ? "Delete" : "Move to Trash") : undefined}
              onRemove={() => api().removeSkill(skill.name)}
            />
          ))}
          {open === "+new" ? (
            <FileEditor
              title="New skill"
              detail="The description decides when it's used. effect is none to show the result, or note to save it as a note."
              text=""
              start={NEW_SKILL}
              open
              onToggle={() => toggle("+new")}
              onSave={async (text) => {
                const result = await api().saveSkill({ text });
                if (result.ok) setOpen(null);
                return result;
              }}
            />
          ) : (
            <button className="btn self-start" onClick={() => setOpen("+new")}>
              Add a skill
            </button>
          )}
          <h2 className="page-head mt-4">How requests become steps</h2>
          {data && (
            <FileEditor
              title="Planner prompt"
              detail="Reads your message, tells what you pasted from what you asked, and picks the skills. The app fills in the parts in {{double braces}}."
              badge={data.planner.changed ? "Changed by you" : "Built in"}
              text={data.planner.text}
              open={open === "+planner"}
              onToggle={() => toggle("+planner")}
              onSave={(text) => api().savePlanner(text)}
              removeLabel={data.planner.changed ? "Restore original" : undefined}
              onRemove={() => api().restorePlanner()}
            />
          )}
        </div>
      </div>
    </div>
  );
}
