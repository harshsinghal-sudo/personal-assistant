import type { ReactNode } from "react";

// Building blocks shared by the Settings sections.

export function Section({ id, title, children, note }: { id?: string; title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} className="settings-section">
      <h2 className="text-[13px] font-semibold text-ink-100">{title}</h2>
      {note && <p className="mt-0.5 text-[12px] text-ink-400">{note}</p>}
      <div className="mt-3 flex flex-col gap-3">{children}</div>
    </section>
  );
}

/** A label and its controls, side by side, or the controls below when they don't fit (a phone). */
export function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
      <div className="min-w-0 flex-1 basis-40">
        <p className="text-[13px] text-ink-200">{label}</p>
        {hint && <p className="mt-0.5 text-[12px] text-ink-400">{hint}</p>}
      </div>
      <div className="flex max-w-full flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}


export function Status({ ok, children }: { ok: boolean | null; children: ReactNode }) {
  return (
    <span className="flex items-center gap-1.5 text-[12.5px] text-ink-300">
      <span className={`dot ${ok === null ? "dot-idle" : ok ? "dot-ok" : "dot-bad"}`} />
      {children}
    </span>
  );
}

export function Toggle({ checked, onChange }: { checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <button role="switch" aria-checked={checked} className={`toggle ${checked ? "toggle-on" : ""}`} onClick={() => onChange(!checked)}>
      <span />
    </button>
  );
}
