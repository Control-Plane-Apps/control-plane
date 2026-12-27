import { useEffect } from "react";

/**
 * Marks a coordinator update read once its inline row is on screen: the thread
 * is at its end, visible and focused. A background window or a reader scrolled
 * into history leaves it unread until they come back. The Assistant's list
 * marks itself read, so it is skipped here.
 */
export function useQuietReadWhenSeen(input: {
  revision: number | undefined;
  unread: boolean;
  assistant: boolean;
  scrolledUp: boolean;
  syncing: boolean;
  markRead: (revision: number) => void;
}) {
  const { revision, unread, assistant, scrolledUp, syncing, markRead } = input;
  useEffect(() => {
    if (!unread || assistant || scrolledUp || syncing || revision === undefined) return;
    const read = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) markRead(revision);
    };
    read();
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      window.removeEventListener("focus", read);
      document.removeEventListener("visibilitychange", read);
    };
  }, [unread, assistant, scrolledUp, syncing, revision, markRead]);
}
