import { useCallback, useEffect, useState } from "react";
import { api, type KeyPerson, type Profile } from "../lib/api";
import { Row, Section } from "../components/SettingsParts";

// Settings → About me (PRD v5.0, Context): what the user tells the assistant about
// themselves. What the assistant keeps by itself is on the Memory page.

type AreaDraft = { name: string; description: string; terms: string; busy?: boolean; error?: string | null };

type Draft = {
  you: Profile["you"];
  areas: AreaDraft[];
  people: KeyPerson[];
  priority: string;
  muted: string;
  signOff: string;
  tone: string;
  samples: string;
  notes: string;
};

const NOTES_MAX = 500;

const splitList = (text: string) =>
  text
    .split(/[,\n]/)
    .map((part) => part.trim())
    .filter(Boolean);

function toDraft(profile: Profile): Draft {
  return {
    you: { ...profile.you },
    areas: profile.workAreas.map((area) => ({ name: area.name, description: area.description, terms: area.terms.join(", ") })),
    people: profile.keyPeople.map((person) => ({ ...person })),
    priority: profile.priorityChannels.join(", "),
    muted: profile.mutedChannels.join(", "),
    signOff: profile.writing.signOff,
    tone: profile.writing.tone,
    samples: profile.writing.samples.join("\n\n"),
    notes: profile.notes,
  };
}

function fromDraft(draft: Draft): Profile {
  return {
    you: { ...draft.you },
    workAreas: draft.areas
      .filter((area) => area.name.trim())
      .map((area) => ({ name: area.name.trim(), description: area.description.trim(), terms: splitList(area.terms) })),
    keyPeople: draft.people.filter((person) => person.name.trim()),
    priorityChannels: splitList(draft.priority),
    mutedChannels: splitList(draft.muted),
    writing: {
      signOff: draft.signOff.trim(),
      tone: draft.tone.trim(),
      samples: draft.samples
        .split(/\n\s*\n/)
        .map((sample) => sample.trim())
        .filter(Boolean),
    },
    notes: draft.notes.trim(),
  };
}

function Field({
  label,
  value,
  onChange,
  placeholder,
  mono,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  mono?: boolean;
}) {
  return (
    <label className="block min-w-0">
      <span className="field-label">{label}</span>
      <input
        className={`field w-full ${mono ? "font-mono" : ""}`}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function Subhead({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="mt-1">
      <p className="text-[12.5px] font-medium text-ink-200">{title}</p>
      {hint && <p className="text-[12px] text-ink-400">{hint}</p>}
    </div>
  );
}

export function AboutMeSection() {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saved, setSaved] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [filling, setFilling] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = useCallback(() => {
    void api()
      .getProfile()
      .then((profile) => {
        setDraft(toDraft(profile));
        setSaved(JSON.stringify(fromDraft(toDraft(profile))));
      });
  }, []);
  useEffect(load, [load]);

  if (!draft) return null;
  const dirty = JSON.stringify(fromDraft(draft)) !== saved;
  const update = (patch: Partial<Draft>) => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
    setMessage(null);
  };
  const setArea = (index: number, patch: Partial<AreaDraft>) =>
    setDraft((current) =>
      current ? { ...current, areas: current.areas.map((area, i) => (i === index ? { ...area, ...patch } : area)) } : current
    );
  const setPerson = (index: number, patch: Partial<KeyPerson>) =>
    update({ people: draft.people.map((person, i) => (i === index ? { ...person, ...patch } : person)) });

  const save = async () => {
    setSaving(true);
    const result = await api().saveProfile(fromDraft(draft));
    setSaving(false);
    if (!result.ok) {
      setMessage({ ok: false, text: result.error });
      return;
    }
    setDraft(toDraft(result.profile));
    setSaved(JSON.stringify(fromDraft(toDraft(result.profile))));
    setMessage({ ok: true, text: "Saved. The assistant uses it from your next request." });
  };

  const fillFromSlack = async () => {
    setFilling(true);
    const result = await api().fillProfileFromSlack();
    setFilling(false);
    if (!result.ok) {
      setMessage({ ok: false, text: result.error });
      return;
    }
    // Only empty fields are filled, so nothing the user typed is lost.
    const you = { ...draft.you };
    for (const key of Object.keys(you) as (keyof Profile["you"])[]) {
      if (!you[key] && result.you[key]) you[key] = result.you[key];
    }
    update({ you });
    setMessage({ ok: true, text: "Filled from your Slack profile. Check it, then Save." });
  };

  const suggest = async (index: number) => {
    const area = draft.areas[index];
    setArea(index, { busy: true, error: null });
    const result = await api().suggestWorkArea({ name: area.name, description: area.description });
    if (!result.ok) {
      setArea(index, { busy: false, error: result.error });
      return;
    }
    const terms = [...splitList(area.terms)];
    for (const term of result.terms) {
      if (!terms.some((t) => t.toLowerCase() === term.toLowerCase())) terms.push(term);
    }
    setArea(index, {
      busy: false,
      description: area.description.trim() ? area.description : result.description,
      terms: terms.join(", "),
    });
    setMessage(null);
  };

  return (
    <Section
      title="About me"
      note="What the assistant knows about you. It reads this before every request. Only you change it."
    >
      <Row label="You" hint="Your name and Slack id help it find what's about you.">
        <button className="btn" disabled={filling} onClick={() => void fillFromSlack()}>
          {filling ? "Reading Slack…" : "Fill from Slack"}
        </button>
      </Row>
      <div className="grid grid-cols-1 gap-2 wide:grid-cols-2">
        <Field label="Name" value={draft.you.name} onChange={(name) => update({ you: { ...draft.you, name } })} />
        <Field label="Title" value={draft.you.title} onChange={(title) => update({ you: { ...draft.you, title } })} />
        <Field
          label="Slack user id"
          mono
          placeholder="U0…"
          value={draft.you.slackUserId}
          onChange={(slackUserId) => update({ you: { ...draft.you, slackUserId } })}
        />
        <Field
          label="Time zone"
          placeholder="Asia/Kolkata"
          value={draft.you.timeZone}
          onChange={(timeZone) => update({ you: { ...draft.you, timeZone } })}
        />
      </div>

      <Subhead
        title="Work areas"
        hint="What you work on. Search terms are the words people actually write about it in Slack. Suggest fills them in for you to edit."
      />
      {draft.areas.map((area, index) => (
        <div key={index} className="card-box flex flex-col gap-2">
          <div className="flex gap-2">
            <input
              className="field flex-1"
              placeholder="Work area, e.g. KYC"
              value={area.name}
              onChange={(event) => setArea(index, { name: event.target.value })}
            />
            <button className="btn" disabled={!area.name.trim() || area.busy} onClick={() => void suggest(index)}>
              {area.busy ? "Thinking…" : "Suggest"}
            </button>
            <button className="btn" onClick={() => update({ areas: draft.areas.filter((_, i) => i !== index) })}>
              Remove
            </button>
          </div>
          <input
            className="field"
            placeholder="What it covers (optional)"
            value={area.description}
            onChange={(event) => setArea(index, { description: event.target.value })}
          />
          <input
            className="field"
            placeholder='Search terms, separated by commas: KYC, eKYC, "video KYC"'
            value={area.terms}
            onChange={(event) => setArea(index, { terms: event.target.value })}
          />
          {area.error && <p className="text-[12px] text-err">{area.error}</p>}
        </div>
      ))}
      {draft.areas.length < 10 && (
        <div>
          <button className="btn" onClick={() => update({ areas: [...draft.areas, { name: "", description: "", terms: "" }] })}>
            Add work area
          </button>
        </div>
      )}

      <Subhead title="Key people" hint="The people who matter most, and who they are to you." />
      {draft.people.map((person, index) => (
        <div key={index} className="flex flex-wrap gap-2">
          <input
            className="field flex-1 basis-full wide:basis-0"
            placeholder="Name, e.g. Priya Shah"
            value={person.name}
            onChange={(event) => setPerson(index, { name: event.target.value })}
          />
          <input
            className="field flex-1"
            placeholder="Who they are to you, e.g. my manager"
            value={person.note}
            onChange={(event) => setPerson(index, { note: event.target.value })}
          />
          <button className="btn" onClick={() => update({ people: draft.people.filter((_, i) => i !== index) })}>
            Remove
          </button>
        </div>
      ))}
      {draft.people.length < 20 && (
        <div>
          <button className="btn" onClick={() => update({ people: [...draft.people, { name: "", note: "" }] })}>
            Add person
          </button>
        </div>
      )}

      <Subhead title="Channels" />
      <div className="grid grid-cols-1 gap-2 wide:grid-cols-2">
        <Field label="Priority channels" placeholder="#kyc-ops, #onboarding" value={draft.priority} onChange={(priority) => update({ priority })} />
        <Field label="Muted channels" placeholder="#random" value={draft.muted} onChange={(muted) => update({ muted })} />
      </div>

      <Subhead title="How you write" hint="Used when it writes a message for you to send." />
      <div className="grid grid-cols-1 gap-2 wide:grid-cols-2">
        <Field label="Sign-off" placeholder="– Jai" value={draft.signOff} onChange={(signOff) => update({ signOff })} />
        <Field label="Tone" placeholder="Short and direct, no emoji" value={draft.tone} onChange={(tone) => update({ tone })} />
      </div>
      <label className="block">
        <span className="field-label">A few messages you wrote (optional, a blank line between each, up to 3)</span>
        <textarea className="field w-full" rows={3} value={draft.samples} onChange={(event) => update({ samples: event.target.value })} />
      </label>

      <label className="block">
        <span className="field-label">
          Anything else it should know ({draft.notes.length}/{NOTES_MAX})
        </span>
        <textarea
          className="field w-full"
          rows={2}
          maxLength={NOTES_MAX}
          placeholder="I own the video-KYC flow; approvals come to me."
          value={draft.notes}
          onChange={(event) => update({ notes: event.target.value })}
        />
      </label>

      <div className="flex items-center gap-3">
        <button className="btn btn-primary" disabled={!dirty || saving} onClick={() => void save()}>
          {saving ? "Saving…" : "Save"}
        </button>
        {dirty && !message && <span className="text-[12px] text-ink-400">Unsaved changes</span>}
        {dirty && (
          <button className="link-btn text-[12px]" onClick={load}>
            Discard
          </button>
        )}
        {message && <span className={`text-[12px] ${message.ok ? "text-ok" : "text-err"}`}>{message.text}</span>}
      </div>
    </Section>
  );
}
