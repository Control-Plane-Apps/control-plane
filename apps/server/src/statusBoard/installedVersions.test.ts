import { expect, it } from "@effect/vitest";

import { appRepository } from "./installedVersions.ts";

it("reads this app's repository from its package metadata", () => {
  expect(appRepository("git+https://github.com/Acme/App.git")).toBe("github.com/acme/app");
  expect(appRepository("https://github.com/acme/app")).toBe("github.com/acme/app");
  expect(appRepository(undefined)).toBeUndefined();
  expect(appRepository("acme/app")).toBeUndefined();
});
