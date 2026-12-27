import { useEffect, useState } from "react";
import { api, type NotebookNote } from "../lib/api";
import { Markdown } from "../components/Markdown";

function matches(note: NotebookNote, query: string): boolean {
  const text = `${note.title} ${note.tags.join(" ")} ${note.created} ${note.body}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

/** The notes saved from chat, newest first. Each is a Markdown file, on this Mac or the server. */
export function NotesPage() {
  const [notes, setNotes] = useState<NotebookNote[] | null>(null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    const load = () => void api().listNotebook().then(setNotes);
    load();
    const stops = [api().on("skills:changed", load), api().on("resync", load)];
    return () => stops.forEach((stop) => stop());
  }, []);
  const web = Boolean(api().web);
  const shown = (notes ?? []).filter((note) => matches(note, query.trim()));
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="drag flex h-12 shrink-0 items-center border-b border-ink-800 px-5">
        <h1 className="text-[13px] font-medium text-ink-200">Notes</h1>
      </header>
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-2xl flex-col gap-3 p-6">
          {notes?.length ? (
            <input className="field w-full" placeholder="Search notes" value={query} onChange={(event) => setQuery(event.target.value)} />
          ) : null}
          {problem && <p className="text-[12px] text-err">{problem}</p>}
          {notes?.length === 0 && (
            <p className="text-[13px] leading-relaxed text-ink-400">
              No notes yet. In a chat, paste a meeting transcript and write “make a note of this meeting” under it.
            </p>
          )}
          {notes?.length && !shown.length ? <p className="text-[13px] text-ink-400">No note has those words.</p> : null}
          {shown.map((note) => (
            <article key={note.id} className="rounded-lg border border-ink-800 p-3">
              <button className="flex w-full items-baseline gap-3 text-left" aria-expanded={open === note.id} onClick={() => setOpen(open === note.id ? null : note.id)}>
                <span className="min-w-0 flex-1 text-[13px] font-medium text-ink-100">{note.title}</span>
                <span className="shrink-0 text-[12px] text-ink-400">{note.created}</span>
              </button>
              {note.tags.length > 0 && <p className="mt-0.5 text-[12px] text-ink-400">{note.tags.join(" · ")}</p>}
              {open === note.id && (
                <div className="mt-3 border-t border-ink-800 pt-3">
                  <Markdown text={note.body} />
                  <div className="mt-3 flex justify-end gap-2">
                    <button className="btn" onClick={() => void api().copyText(note.body)}>
                      Copy
                    </button>
                    {!web && (
                      <button className="btn" onClick={() => void api().revealNotebookNote(note.id)}>
                        Show in Finder
                      </button>
                    )}
                    <button
                      className="btn"
                      onClick={() => {
                        if (web && !window.confirm(`Delete “${note.title}”? This can't be undone.`)) return;
                        void api()
                          .removeNotebookNote(note.id)
                          .then((ok) => setProblem(ok ? null : web ? "Couldn't delete that note." : "Couldn't move that note to the Trash."));
                      }}
                    >
                      {web ? "Delete" : "Move to Trash"}
                    </button>
                  </div>
                </div>
              )}
            </article>
          ))}
        </div>
      </div>
    </div>
  );
}
