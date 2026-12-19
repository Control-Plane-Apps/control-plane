import { describe, expect, it } from "vite-plus/test";

import { cardAge, homeCards, showsTodayHome } from "./assistantTodayHome.logic";

const item = (key: string) => ({ key });

describe("homeCards", () => {
  it("puts waiting questions in the last of three cards", () => {
    const cards = homeCards([item("a"), item("b"), item("c")], 2);
    expect(cards.map((card) => card.kind)).toEqual(["project", "project", "questions"]);
  });

  it("shows the morning brief only when a slot is free", () => {
    expect(homeCards([item("a")], 0).map((card) => card.kind)).toEqual(["project", "brief"]);
    expect(homeCards([], 0).map((card) => card.kind)).toEqual(["brief"]);
    expect(homeCards([item("a"), item("b"), item("c")], 0).map((card) => card.kind)).toEqual([
      "project",
      "project",
      "project",
    ]);
  });
});

describe("showsTodayHome", () => {
  const openedAt = Date.parse("2026-12-18T12:00:00.000Z");
  const old = [{ createdAt: "2026-12-17T09:00:00.000Z" }];

  it("covers earlier Today chats until dismissed", () => {
    expect(showsTodayHome({ today: true, dismissed: false, openedAt, messages: old })).toBe(true);
    expect(showsTodayHome({ today: true, dismissed: true, openedAt, messages: old })).toBe(false);
  });

  it("gives way to the conversation once a message arrives after opening", () => {
    const messages = [...old, { createdAt: "2026-12-18T12:00:05.000Z" }];
    expect(showsTodayHome({ today: true, dismissed: false, openedAt, messages })).toBe(false);
  });

  it("never covers other channels", () => {
    expect(showsTodayHome({ today: false, dismissed: false, openedAt, messages: old })).toBe(false);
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
