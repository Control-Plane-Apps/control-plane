import type { EnvironmentId } from "@cp/contracts";
import { RegistryContext } from "@effect/atom-react";
import { AtomRegistry } from "effect/unstable/reactivity";
import { act } from "react";
import { create } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";

const source = vi.hoisted(() => ({
  ensure: vi.fn(async () => ({ _tag: "Success", value: { threadId: "assistant-thread" } })),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("~/state/environments", () => {
  const primary = {
    environmentId: "main",
    connection: { phase: "connected" },
    serverConfig: { settings: { defaultModelSelection: null, defaultRuntimeMode: "full-access" } },
  };
  return {
    usePrimaryEnvironment: () => primary,
    useEnvironment: () => null,
    useEnvironments: () => ({ environments: [primary] }),
  };
});
vi.mock("~/state/entities", () => ({ useProjects: () => [], readThreadShell: () => null }));
vi.mock("~/state/server", () => ({ serverEnvironment: { assistantEnsure: "ensure" } }));
vi.mock("~/state/threads", () => ({ threadEnvironment: { startTurn: "start" } }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => source.ensure }));
vi.mock("~/connection/catalog", async () => {
  const { Atom } = await import("effect/unstable/reactivity");
  return {
    environmentCatalog: {
      catalogValueAtom: Atom.keepAlive(
        Atom.make({ isReady: true, entries: new Map(), heldEnvironmentIds: new Set(["other"]) }),
      ),
    },
  };
});

import { environmentCatalog } from "~/connection/catalog";
import { useOpenAssistant } from "./useAssistant";

it("does not create an Assistant here while it may live on a machine not listed yet", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  let assistant!: ReturnType<typeof useOpenAssistant>;
  function Probe() {
    assistant = useOpenAssistant();
    return null;
  }
  await act(async () => {
    create(
      <RegistryContext value={registry}>
        <Probe />
      </RegistryContext>,
    );
  });
  expect(assistant.ready).toBe(false);
  expect(await assistant.open()).toBe(false);
  expect(source.ensure).not.toHaveBeenCalled();

  await act(async () => {
    registry.set(
      environmentCatalog.catalogValueAtom as never,
      {
        isReady: true,
        entries: new Map(),
        heldEnvironmentIds: new Set<EnvironmentId>(),
      } as never,
    );
  });
  expect(assistant.ready).toBe(true);
  await act(async () => void (await assistant.open()));
  expect(source.ensure).toHaveBeenCalledTimes(1);
});
