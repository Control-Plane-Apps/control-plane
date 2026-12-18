import type { ProjectSource, resolveProjectMark } from "@t3tools/contracts";
import { create } from "zustand";

/** The project whose mark leads the card. */
export type SidebarNoticeMark = Parameters<typeof resolveProjectMark>[0] & ProjectSource;

interface NoticeInput {
  id: string;
  /** "info" is a plain confirmation: no mark, title only (with Undo when given). */
  kind: "success" | "needs-you" | "failed" | "info";
  title: string;
  /** Up to two lines on the card; hovering shows all of it. */
  body?: string;
  /** The body is a short status, so "1 of N" follows it when several notices wait. */
  countable?: boolean;
  mark?: SidebarNoticeMark;
  onUndo?: () => void;
  onOpen?: () => void;
}

type Notice = NoticeInput & {
  arrived: number;
  deadline: number;
  exiting: boolean;
};

export const useSidebarNotices = create(() => ({
  cards: [] as Notice[],
  pausedAt: null as number | null,
}));
const lifetime = 4000;
const exitDuration = 150;
let wake: ReturnType<typeof setTimeout> | undefined;

function schedule() {
  clearTimeout(wake);
  const { cards, pausedAt } = useSidebarNotices.getState();
  const deadlines = cards
    .filter((card) => card.exiting || pausedAt === null)
    .map((card) => card.deadline);
  if (!deadlines.length) return;
  wake = setTimeout(
    () => {
      const now = Date.now();
      useSidebarNotices.setState(({ cards, pausedAt }) => ({
        cards: cards
          .filter((card) => !(card.exiting && card.deadline <= now))
          .map((card) =>
            !card.exiting && pausedAt === null && card.deadline <= now
              ? { ...card, exiting: true, deadline: now + exitDuration }
              : card,
          ),
      }));
      schedule();
    },
    Math.max(0, Math.min(...deadlines) - Date.now()),
  );
}

export function addSidebarNotice(input: NoticeInput) {
  const arrived = Date.now();
  useSidebarNotices.setState(({ cards }) => ({
    cards: [
      { ...input, arrived, deadline: arrived + lifetime, exiting: false },
      ...cards.filter((card) => card.id !== input.id),
    ],
  }));
  schedule();
}

export function dismissSidebarNotice(id: string) {
  useSidebarNotices.setState(({ cards }) => ({
    cards: cards.map((card) =>
      card.id === id && !card.exiting
        ? { ...card, exiting: true, deadline: Date.now() + exitDuration }
        : card,
    ),
  }));
  schedule();
}

export function pauseSidebarNotices(pause: boolean) {
  const { pausedAt, cards } = useSidebarNotices.getState();
  if (pause === (pausedAt !== null)) return;
  const now = Date.now();
  useSidebarNotices.setState({
    pausedAt: pause ? now : null,
    cards:
      pausedAt === null
        ? cards
        : cards.map((card) =>
            card.exiting
              ? card
              : {
                  ...card,
                  deadline: now + Math.max(1500, card.deadline - Math.max(card.arrived, pausedAt)),
                },
          ),
  });
  schedule();
}
