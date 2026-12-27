import { useCallback, useEffect, useState } from "react";
import { api, type ChatSummary, type Route } from "../lib/api";
import { useAwakeState, useChatList, useLiveTurns } from "../lib/hooks";
import { ChatView } from "./ChatView";
import { ForYouPage } from "./ForYou";
import { MemoryPage } from "./Memory";
import { NotesPage } from "./Notes";
import { SettingsPage } from "./Settings";
import { SkillsPage } from "./Skills";

type Page = "chats" | "settings" | "foryou" | "memory" | "notes" | "skills";

function when(timestamp: number): string {
  const date = new Date(timestamp);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

/** The chats, newest first: in the sidebar, or as a page of its own on a phone. */
function ChatList({ chats, busy, current, onOpen, onDeleted }: {
  chats: ChatSummary[];
  busy: Set<string>;
  current: string | null;
  onOpen: (id: string) => void;
  onDeleted: (id: string) => void;
}) {
  if (chats.length === 0) return <p className="px-2 py-3 text-[12px] text-ink-400">No chats yet.</p>;
  return chats.map((chat) => (
    <div
      key={chat.id}
      role="button"
      tabIndex={0}
      className={`chat-item group ${chat.id === current ? "chat-item-active" : ""}`}
      onClick={() => onOpen(chat.id)}
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.target === event.currentTarget) onOpen(chat.id);
      }}
    >
      <div className="flex items-baseline gap-2">
        <span className="truncate text-[13px] text-ink-100">{chat.title}</span>
        <span className="ml-auto shrink-0 text-[11px] text-ink-400">
          {busy.has(chat.id) ? <span className="spinner" /> : when(chat.updatedAt)}
        </span>
      </div>
      <div className="flex items-center gap-2">
        <span className="truncate text-[12px] text-ink-400">{chat.preview}</span>
        <button
          className="chat-delete ml-auto text-[11px] text-ink-400 hover:text-err"
          title="Delete chat"
          onClick={(event) => {
            event.stopPropagation();
            if (!window.confirm(`Delete “${chat.title}”? This can't be undone.`)) return;
            void api()
              .deleteChat(chat.id)
              .then(() => onDeleted(chat.id));
          }}
        >
          Delete
        </button>
      </div>
    </div>
  ));
}

const TABS: { page: Page; label: string; icon: string }[] = [
  { page: "foryou", label: "For you", icon: "M3 8.5 6.5 12 13 4.5" },
  { page: "chats", label: "Chats", icon: "M2.5 3.5h11v7.5H7l-3 2.5V11H2.5z" },
  { page: "memory", label: "Memory", icon: "M4 2.5h8v11l-4-3-4 3z" },
  { page: "notes", label: "Notes", icon: "M3.5 2.5h9v11h-9zM6 5.5h4M6 8h4M6 10.5h2.5" },
  { page: "skills", label: "Skills", icon: "M8 2.5 9.5 6.5 13.5 8 9.5 9.5 8 13.5 6.5 9.5 2.5 8 6.5 6.5z" },
  { page: "settings", label: "Settings", icon: "M2.5 5h6m3 0h2M2.5 11h2m3 0h6M10 3.2v3.6M6 9.2v3.6" },
];

/**
 * The main window: For you and chats on the left, the open page on the right. Narrow, as on
 * a phone, the pages are tabs at the bottom, and a chat opens over the list of them.
 */
export function MainWindow({ firstRoute = null }: { firstRoute?: Route | null }) {
  // It opens on what needs the user.
  const [page, setPage] = useState<Page>(firstRoute?.page ?? "foryou");
  const [chatId, setChatId] = useState<string | null>(null);
  /** On a phone: whether the chat covers the list. */
  const [chatShown, setChatShown] = useState(false);
  const [highlight, setHighlight] = useState<number | null>(firstRoute?.briefId ?? null);
  const awake = useAwakeState();
  const [chats] = useChatList();
  const turns = useLiveTurns();
  const busy = new Set(turns.filter((t) => t.status === "running").map((t) => t.chatId));

  const openChat = useCallback((id: string | null) => {
    setChatId(id);
    setPage("chats");
    setChatShown(true);
  }, []);
  const openPage = useCallback((next: Page, briefId: number | null = null) => {
    setPage(next);
    setHighlight(briefId);
    setChatShown(false);
  }, []);

  useEffect(
    () =>
      api().on("main:navigate", (route) => {
        if (route.chatId) openChat(route.chatId);
        else if (route.page) openPage(route.page, route.briefId ?? null);
      }),
    [openChat, openPage]
  );

  // The phone's own Back goes from a chat to the list, instead of out of the app.
  useEffect(() => {
    if (!api().web || !chatShown) return;
    window.history.pushState({ chat: true }, "");
    const back = () => setChatShown(false);
    window.addEventListener("popstate", back);
    return () => {
      window.removeEventListener("popstate", back);
      if (window.history.state?.chat) window.history.back();
    };
  }, [chatShown]);

  const list = (current: string | null) => (
    <ChatList chats={chats} busy={busy} current={current} onOpen={openChat} onDeleted={(id) => id === chatId && setChatId(null)} />
  );
  const inChat = page === "chats" && chatShown;

  return (
    <div className="app-height flex flex-col bg-ink-950 text-ink-100 wide:flex-row">
      <aside className="hidden w-64 shrink-0 flex-col border-r border-ink-800 bg-ink-900 wide:flex">
        <div className="drag h-12 shrink-0" />
        <div className="px-2 pb-2">
          <button className={`nav-item flex items-center ${page === "foryou" ? "nav-item-active" : ""}`} onClick={() => openPage("foryou")}>
            For you
            {awake?.openCount ? <span className="count-badge">{awake.openCount}</span> : null}
          </button>
          <button className={`nav-item ${page === "memory" ? "nav-item-active" : ""}`} onClick={() => openPage("memory")}>
            Memory
          </button>
          <button className={`nav-item ${page === "notes" ? "nav-item-active" : ""}`} onClick={() => openPage("notes")}>
            Notes
          </button>
          <button className={`nav-item ${page === "skills" ? "nav-item-active" : ""}`} onClick={() => openPage("skills")}>
            Skills
          </button>
        </div>
        <div className="px-3 pb-2">
          <button className="btn w-full justify-center" onClick={() => openChat(null)}>
            New chat
          </button>
        </div>
        <nav className="flex-1 overflow-y-auto px-2">{list(page === "chats" ? chatId : null)}</nav>
        <div className="border-t border-ink-800 p-2">
          <button className={`nav-item ${page === "settings" ? "nav-item-active" : ""}`} onClick={() => openPage("settings")}>
            Settings
          </button>
        </div>
      </aside>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {page === "settings" ? (
          <SettingsPage />
        ) : page === "foryou" ? (
          <ForYouPage highlight={highlight} />
        ) : page === "memory" ? (
          <MemoryPage />
        ) : page === "notes" ? (
          <NotesPage />
        ) : page === "skills" ? (
          <SkillsPage />
        ) : (
          <>
            {!chatShown && (
              <div className="flex min-h-0 flex-1 flex-col wide:hidden">
                <header className="flex h-12 shrink-0 items-center border-b border-ink-800 px-4">
                  <h1 className="text-[13px] font-medium text-ink-200">Chats</h1>
                  <button className="btn ml-auto" onClick={() => openChat(null)}>
                    New chat
                  </button>
                </header>
                <div className="flex-1 overflow-y-auto p-2">{list(null)}</div>
              </div>
            )}
            <div className={`min-h-0 flex-1 flex-col wide:flex ${chatShown ? "flex" : "hidden"}`}>
              <ChatView chatId={chatId} setChatId={setChatId} onBack={() => setChatShown(false)} />
            </div>
          </>
        )}
      </main>
      {!inChat && (
        <nav className="tab-bar wide:hidden" aria-label="Pages">
          {TABS.map((tab) => (
            <button
              key={tab.page}
              className={`tab ${page === tab.page ? "tab-active" : ""}`}
              aria-current={page === tab.page ? "page" : undefined}
              onClick={() => openPage(tab.page)}
            >
              <span className="relative">
                <svg viewBox="0 0 16 16" width="20" height="20" aria-hidden>
                  <path d={tab.icon} stroke="currentColor" strokeWidth="1.3" fill="none" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                {tab.page === "foryou" && awake?.openCount ? <span className="count-badge tab-count">{awake.openCount}</span> : null}
              </span>
              {tab.label}
            </button>
          ))}
        </nav>
      )}
    </div>
  );
}
