import { forwardRef, useImperativeHandle, useRef, useState } from "react";

export interface ComposerHandle {
  focus(): void;
}

/** The text box, with Send (or Stop while the assistant answers). */
export const Composer = forwardRef<
  ComposerHandle,
  {
    running: boolean;
    placeholder: string;
    /** Answers whether it was sent. */
    onSend: (text: string) => Promise<boolean>;
    onStop: () => void;
  }
>(function Composer({ running, placeholder, onSend, onStop }, ref) {
  const [text, setText] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => ({ focus: () => input.current?.focus() }), []);

  const send = () => {
    if (!text.trim()) return;
    setText("");
    void onSend(text).then((sent) => {
      // Unless they've started on something else.
      if (!sent) setText((current) => current || text);
    });
  };

  return (
    <div className="composer">
      <textarea
        ref={input}
        rows={1}
        enterKeyHint="send"
        className="composer-input"
        placeholder={placeholder}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          const el = event.target;
          el.style.height = "auto";
          el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            send();
          }
        }}
      />
      {running && !text.trim() ? (
        <button className="icon-btn" title="Stop" onClick={onStop}>
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
            <rect x="3" y="3" width="10" height="10" rx="2" fill="currentColor" />
          </svg>
        </button>
      ) : (
        <button className="icon-btn icon-btn-send" title="Send" disabled={!text.trim()} onClick={send}>
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
            <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" stroke="currentColor" strokeWidth="1.7" fill="none" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}
    </div>
  );
});
