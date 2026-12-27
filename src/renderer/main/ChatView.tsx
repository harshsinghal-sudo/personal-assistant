import { useConversation } from "../lib/useConversation";
import { Conversation } from "../components/Conversation";
import { Composer } from "../components/Composer";

/** One chat in the main window, with the same composer as the panel. */
export function ChatView({ chatId, setChatId, onBack }: {
  chatId: string | null;
  setChatId: (id: string | null) => void;
  /** To the list of chats, where the chat covers it (a phone). */
  onBack: () => void;
}) {
  const conversation = useConversation(chatId, setChatId);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="drag flex h-12 shrink-0 items-center gap-1 border-b border-ink-800 px-2 wide:px-5">
        <button className="icon-btn wide:hidden" aria-label="Back to chats" onClick={onBack}>
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
            <path d="M10 3 5 8l5 5" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <h1 className="truncate text-[13px] font-medium text-ink-200">
          {conversation.chat?.title ?? (chatId ? "" : "New chat")}
        </h1>
      </header>
      <Conversation
        chat={conversation.chat}
        chatId={chatId}
        turns={conversation.turns}
        onAnswer={conversation.answerCard}
        empty={
          <div className="empty">
            <p className="text-[15px] text-ink-100">Start a new chat</p>
            <p className="mt-1 text-[12.5px] text-ink-400">Ask about your Slack, or anything else.</p>
          </div>
        }
      />
      <div className="mx-auto w-full max-w-3xl">
        {conversation.notice && <p className="px-4 pb-1 text-[12px] text-err">{conversation.notice}</p>}
        <div className="safe-bottom p-4 pt-1">
          <Composer
            running={Boolean(conversation.running)}
            placeholder={conversation.pendingQuestion ? "Your answer…" : "Ask anything…"}
            onSend={conversation.submit}
            onStop={conversation.stop}
          />
        </div>
      </div>
    </div>
  );
}
