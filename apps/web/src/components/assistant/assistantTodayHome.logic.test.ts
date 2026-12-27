import { describe, expect, it } from "vite-plus/test";

import {
  TODAY_HOME_AWAY_MS,
  cardAge,
  homeCards,
  showsEarlierChatsPill,
  showsTodayHome,
} from "./assistantTodayHome.logic";

const item = (key: string) => ({ key });

describe("homeCards", () => {
  it("puts waiting questions in the last of three cards", () => {
    const cards = homeCards([item("a"), item("b"), item("c")], 2);
    expect(cards.map((card) => card.kind)).toEqual(["project", "project", "questions"]);
  });

  it("shows no cards when nothing waits, so the brief never stands alone", () => {
    expect(homeCards([], 0)).toEqual([]);
    expect(homeCards([], 2).map((card) => card.kind)).toEqual(["questions"]);
  });

  it("shows the morning brief only when a slot is free", () => {
    expect(homeCards([item("a")], 0).map((card) => card.kind)).toEqual(["project", "brief"]);
    expect(homeCards([item("a"), item("b"), item("c")], 0).map((card) => card.kind)).toEqual([
      "project",
      "project",
      "project",
    ]);
  });
});

describe("showsTodayHome", () => {
  const openedAt = Date.parse("2026-12-18T12:00:00.000Z");
  const at = (msBeforeOpen: number) => ({
    createdAt: new Date(openedAt - msBeforeOpen).toISOString(),
  });
  const base = { today: true, dismissed: false, openedAt, lastViewedAt: null };
  const away = [at(TODAY_HOME_AWAY_MS + 60_000)];
  const recent = [at(TODAY_HOME_AWAY_MS - 60_000)];

  it("shows over an empty Today chat", () => {
    expect(showsTodayHome({ ...base, messages: [] })).toBe(true);
  });

  it("lands in the conversation after recent activity", () => {
    expect(showsTodayHome({ ...base, messages: recent })).toBe(false);
  });

  it("shows after six hours or more without activity", () => {
    expect(showsTodayHome({ ...base, messages: [at(TODAY_HOME_AWAY_MS)] })).toBe(true);
    expect(showsTodayHome({ ...base, messages: away })).toBe(true);
  });

  it("counts a recent view in this client as activity", () => {
    const lastViewedAt = openedAt - 60_000;
    expect(showsTodayHome({ ...base, lastViewedAt, messages: away })).toBe(false);
    expect(
      showsTodayHome({ ...base, lastViewedAt: openedAt - TODAY_HOME_AWAY_MS, messages: away }),
    ).toBe(true);
  });

  it("gives way once a message arrives after opening or it is dismissed", () => {
    const after = { createdAt: new Date(openedAt + 5_000).toISOString() };
    expect(showsTodayHome({ ...base, messages: [...away, after] })).toBe(false);
    expect(showsTodayHome({ ...base, messages: [after] })).toBe(false);
    expect(showsTodayHome({ ...base, dismissed: true, messages: away })).toBe(false);
  });

  it("never covers other channels", () => {
    expect(showsTodayHome({ ...base, today: false, messages: away })).toBe(false);
  });
});

describe("cardAge", () => {
  const now = Date.parse("2026-12-18T12:00:00.000Z");
  it("uses the shortest unit", () => {
    expect(cardAge("2026-12-18T11:59:30.000Z", now)).toBe("now");
    expect(cardAge("2026-12-18T11:15:00.000Z", now)).toBe("45m");
    expect(cardAge("2026-12-18T07:00:00.000Z", now)).toBe("5h");
    expect(cardAge("2026-12-16T11:00:00.000Z", now)).toBe("2d");
  });
});

describe("showsEarlierChatsPill", () => {
  it("shows on the empty-day welcome whenever earlier chats exist", () => {
    expect(
      showsEarlierChatsPill({ homeCoversChat: false, loadedMessages: 0, hasOlderTurns: true }),
    ).toBe(true);
  });

  it("shows while the home covers a loaded conversation", () => {
    expect(
      showsEarlierChatsPill({ homeCoversChat: true, loadedMessages: 4, hasOlderTurns: false }),
    ).toBe(true);
  });

  it("hides with no earlier chats, or once the conversation is on screen", () => {
    expect(
      showsEarlierChatsPill({ homeCoversChat: false, loadedMessages: 0, hasOlderTurns: false }),
    ).toBe(false);
    expect(
      showsEarlierChatsPill({ homeCoversChat: false, loadedMessages: 4, hasOlderTurns: true }),
    ).toBe(false);
  });
});
