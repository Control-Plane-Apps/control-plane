import { createElement, Fragment } from "react";
import { describe, expect, it } from "vite-plus/test";

import { flattenSettingsChildren } from "./settingsRowPosition";

describe("flattenSettingsChildren", () => {
  it("opens fragments and drops empty slots so the last real row is last", () => {
    const rows = flattenSettingsChildren([
      createElement("a", { key: "a" }),
      false,
      null,
      createElement(
        Fragment,
        { key: "f" },
        createElement("b", { key: "b" }),
        undefined,
        createElement("c", { key: "c" }),
      ),
    ]);
    expect(rows.map((row) => (row as { type: string }).type)).toEqual(["a", "b", "c"]);
  });
});
