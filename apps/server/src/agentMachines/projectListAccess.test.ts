import { AuthAdministrativeScopes, AuthStandardClientScopes } from "@t3tools/contracts";
import { expect, it } from "vitest";
import { canUseProjectListUi } from "./projectListAccess.ts";

it("allows the owner client to manage sharing and denies raw admin bearers, ordinary clients and machine callers", () => {
  const cli = { method: "bearer-access-token", scopes: AuthAdministrativeScopes } as const;
  expect(canUseProjectListUi(cli, false, "projectListPreference")).toBe(false);
  expect(canUseProjectListUi(cli, false, "projectListRead")).toBe(false);
  expect(canUseProjectListUi(cli, true, "projectListPreference")).toBe(true);
  const client = { method: "browser-session-cookie", scopes: AuthStandardClientScopes } as const;
  expect(canUseProjectListUi(client, false, "projectListPreference")).toBe(false);
  expect(canUseProjectListUi(client, false, "projectListRead")).toBe(true);
  expect(
    canUseProjectListUi(
      { method: "bearer-access-token", scopes: ["orchestration:read", "orchestration:operate"] },
      false,
      "projectListPreference",
    ),
  ).toBe(false);
});
