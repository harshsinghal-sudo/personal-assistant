import { useCallback, useEffect, useRef, useState } from "react";
import { api, formatHotkey } from "../lib/api";
import { useAppState, useAwakeState } from "../lib/hooks";
import { useConversation } from "../lib/useConversation";
import { Conversation } from "../components/Conversation";
import { Composer, type ComposerHandle } from "../components/Composer";

// A request within this long of the last one continues the same chat.
const CONTINUE_CHAT_MS = 10 * 60_000;

/** The quick panel: hotkey, type, watch the answer stream in. */
export function Panel() {
  const [chatId, setChatId] = useState<string | null>(null);
  const lastActivity = useRef(0);
  const conversation = useConversation(chatId, (id) => {
    setChatId(id);
    lastActivity.current = Date.now();
  });
  const [appState] = useAppState();
  const awake = useAwakeState();
  const composer = useRef<ComposerHandle>(null);

  // The hotkey shows the panel: a fresh chat after a long pause, and the text box ready.
  useEffect(
    () =>
      api().on("panel:shown", ({ opened }) => {
        if (opened && !conversation.running && Date.now() - lastActivity.current > CONTINUE_CHAT_MS) setChatId(null);
        composer.current?.focus();
      }),
    [conversation.running]
  );

  const hide = useCallback(() => void api().hidePanel(), []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      hide();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hide]);

  const title = conversation.chat?.title ?? (chatId ? "" : "New chat");
  const hotkey = appState ? formatHotkey(appState.settings.hotkey) : "";

  return (
    <div className="panel-shell">
      <div className="panel">
        <header className="panel-header">
          <span className="truncate text-[12.5px] text-ink-300">{title}</span>
          <div className="ml-auto flex items-center gap-1">
            <button
              className="ghost-btn"
              title="New chat"
              onClick={() => {
                setChatId(null);
                composer.current?.focus();
              }}
            >
              New
            </button>
            <button
              className="ghost-btn"
              title="Open in the main window"
              onClick={() => void api().openMain(chatId ? { chatId } : { page: "chats" })}
            >
              Open
            </button>
            <button className="ghost-btn" title="Hide (Esc)" onClick={hide}>
              ✕
            </button>
          </div>
        </header>
        {awake?.openCount ? (
          <button className="panel-banner" onClick={() => void api().openMain({ page: "foryou" })}>
            {awake.openCount} {awake.openCount === 1 ? "thing matters" : "things matter"} right now →
          </button>
        ) : null}

        <Conversation
          chat={conversation.chat}
          chatId={chatId}
          turns={conversation.turns}
          onAnswer={conversation.answerCard}
          empty={
            <div className="empty">
              <p className="text-[15px] text-ink-100">What can I help with?</p>
              <p className="mt-1 text-[12.5px] text-ink-400">
                Type, then press ⏎ to send. Esc{hotkey ? ` or ${hotkey}` : ""} hides this.
              </p>
            </div>
          }
        />

        {conversation.pendingQuestion && (
          <p className="px-4 pb-1 text-[12px] text-accent">Answer the question above: type or pick an option.</p>
        )}
        {conversation.notice && <p className="px-4 pb-1 text-[12px] text-err">{conversation.notice}</p>}
        <div className="p-3 pt-1">
          <Composer
            ref={composer}
            running={Boolean(conversation.running)}
            placeholder={conversation.pendingQuestion ? "Your answer…" : "Ask anything…"}
            onSend={(text) => {
              lastActivity.current = Date.now();
              return conversation.submit(text);
            }}
            onStop={conversation.stop}
          />
        </div>
      </div>
    </div>
  );
}
