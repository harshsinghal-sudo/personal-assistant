import { useCallback, useEffect, useState } from "react";
import { api, type AppState, type AwakeState, type Chat, type ChatSummary, type ForYou, type LiveTurn, type MemoryOverview } from "./api";

const ENDED_TURN_KEEP_MS = 60_000;

/** Every running turn, and recently ended ones, as main reports them. */
export function useLiveTurns(): LiveTurn[] {
  const [turns, setTurns] = useState<Map<string, LiveTurn>>(new Map());
  useEffect(() => {
    let alive = true;
    const load = () =>
      void api()
        .liveTurns()
        .then((list) => {
          if (alive) setTurns(new Map(list.map((turn) => [turn.id, turn])));
        });
    load();
    const offSync = api().on("resync", load);
    const off = api().on("turn:update", (turn) => {
      setTurns((previous) => {
        const next = new Map(previous);
        next.set(turn.id, turn);
        const now = Date.now();
        for (const [id, t] of next) if (t.endedAt && now - t.endedAt > ENDED_TURN_KEEP_MS) next.delete(id);
        return next;
      });
    });
    return () => {
      alive = false;
      off();
      offSync();
    };
  }, []);
  return [...turns.values()].sort((a, b) => a.startedAt - b.startedAt);
}

/** One chat from the database, reloaded whenever main says it changed. */
export function useChat(chatId: string | null): Chat | null {
  const [chat, setChat] = useState<Chat | null>(null);
  useEffect(() => {
    if (!chatId) {
      setChat(null);
      return;
    }
    let alive = true;
    const load = () =>
      void api()
        .getChat(chatId)
        .then((loaded) => {
          if (alive) setChat(loaded);
        });
    load();
    const off = api().on("chats:changed", (event) => {
      if (event.chatId === chatId) load();
    });
    const offSync = api().on("resync", load);
    return () => {
      alive = false;
      off();
      offSync();
    };
  }, [chatId]);
  return chat?.id === chatId ? chat : null;
}

export function useChatList(): [ChatSummary[], () => void] {
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const reload = useCallback(() => void api().listChats().then(setChats), []);
  useEffect(() => {
    reload();
    const offs = [api().on("chats:changed", reload), api().on("resync", reload)];
    return () => offs.forEach((off) => off());
  }, [reload]);
  return [chats, reload];
}

export function useAppState(): [AppState | null, () => void] {
  const [state, setState] = useState<AppState | null>(null);
  const reload = useCallback(() => void api().appState().then(setState), []);
  useEffect(() => {
    reload();
    const offs = [api().on("settings:changed", setState), api().on("resync", reload)];
    return () => offs.forEach((off) => off());
  }, [reload]);
  return [state, reload];
}

/** The For you page, reloaded whenever main says something on it changed. */
export function useForYou(): ForYou | null {
  const [page, setPage] = useState<ForYou | null>(null);
  useEffect(() => {
    const reload = () => void api().listBriefs().then(setPage);
    reload();
    const offs = [api().on("briefs:changed", reload), api().on("memory:changed", reload), api().on("resync", reload)];
    return () => offs.forEach((off) => off());
  }, []);
  return page;
}

/** What the assistant keeps, for the Memory page. */
export function useMemory(): MemoryOverview | null {
  const [memory, setMemory] = useState<MemoryOverview | null>(null);
  useEffect(() => {
    const reload = () => void api().memoryOverview().then(setMemory);
    reload();
    const offs = [api().on("memory:changed", reload), api().on("briefs:changed", reload), api().on("resync", reload)];
    return () => offs.forEach((off) => off());
  }, []);
  return memory;
}

/** Awake mode's state: last check, sources, how many briefs need the user. */
export function useAwakeState(): AwakeState | null {
  const [state, setState] = useState<AwakeState | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () =>
      void api()
        .awakeState()
        .then((loaded) => {
          if (alive) setState(loaded);
        });
    load();
    const offs = [api().on("awake:state", setState), api().on("resync", load)];
    return () => {
      alive = false;
      offs.forEach((off) => off());
    };
  }, []);
  return state;
}

/** Re-renders every interval, for "2 min ago" labels. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
