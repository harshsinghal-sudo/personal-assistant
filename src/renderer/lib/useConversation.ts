import { useCallback, useState } from "react";
import { api, type LiveTurn, type QuestionCard } from "./api";
import { useChat, useLiveTurns } from "./hooks";

const BUSY_RETRY_MS = 100;
const BUSY_WAIT_MS = 3_000;

/**
 * One conversation shown in a window: the saved chat, its running turn, and how a
 * new request is sent. A request while the assistant is still answering stops that
 * answer first; a reply while it's waiting on a question answers the question.
 */
export function useConversation(chatId: string | null, setChatId: (id: string | null) => void) {
  const chat = useChat(chatId);
  const turns = useLiveTurns();
  const [notice, setNotice] = useState<string | null>(null);

  const running: LiveTurn | undefined = turns.find((t) => t.chatId === chatId && t.status === "running");
  const pendingQuestion = running?.parts
    .map((part) => (part.type === "card" ? part.card : null))
    .find((card): card is QuestionCard => card?.kind === "question" && card.state === "pending");

  const submit = useCallback(
    /** @returns whether it was sent; if not, the words go back in the box */
    async (text: string): Promise<boolean> => {
      const words = text.trim();
      if (!words) return false;
      setNotice(null);
      try {
        if (pendingQuestion) {
          return await api().answerCard({ cardId: pendingQuestion.id, response: { answer: words } });
        }
        if (running) await api().stopTurn(running.id);
        const deadline = Date.now() + BUSY_WAIT_MS;
        for (;;) {
          const result = await api().sendTurn({ chatId, text: words });
          if (result.ok) {
            setChatId(result.chatId);
            return true;
          }
          if (result.code !== "BUSY" || Date.now() > deadline) {
            setNotice(result.message ?? "Couldn't send that.");
            return false;
          }
          await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_MS));
        }
      } catch {
        // Only over the web: the phone had no connection.
        setNotice("That didn't reach the assistant. Check your connection and send it again.");
        return false;
      }
    },
    [chatId, pendingQuestion, running, setChatId]
  );

  const stop = useCallback(() => {
    if (running) void api().stopTurn(running.id);
  }, [running]);

  const answerCard = useCallback((cardId: string, response: Record<string, string>) => {
    void api().answerCard({ cardId, response });
  }, []);

  return { chat, turns, running, pendingQuestion, submit, stop, answerCard, notice, setNotice };
}
