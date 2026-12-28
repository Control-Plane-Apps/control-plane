/** The viewer connections of this window, one for each thread that is looked at. */
import { scopedThreadKey } from "@cp/client-runtime/environment";
import { executeAtomQuery, squashAtomCommandFailure } from "@cp/client-runtime/state/runtime";
import { resolveDeviceHubAccess } from "@cp/client-runtime/state/deviceHubAccess";
import type { EnvironmentId, ScopedThreadRef } from "@cp/contracts";
import { BROWSER_STREAM_PATH } from "@cp/shared/browserStream";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { APP_VERSION } from "~/branding";
import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { readPreparedConnection } from "~/state/session";

import {
  SharedBrowserAccessEndedError,
  SharedBrowserClient,
  type SharedBrowserSocket,
  type SharedBrowserState,
} from "./client";
import { newTabFailedText } from "./controlText";
import { openSharedBrowserSocket } from "./socket";

/** Kept this long without a user, so switching tabs or panels does not reconnect. */
const LINGER_MS = 10_000;

interface Entry {
  readonly client: SharedBrowserClient;
  users: number;
  closing: ReturnType<typeof setTimeout> | null;
}

const entries = new Map<string, Entry>();
/**
 * Threads whose access ended, until their machine sends its tabs again. Outlives
 * the connection, so the server's saved list does not bring the pages back.
 */
const accessEnded = new Set<string>();
const listeners = new Set<() => void>();
const announce = () => {
  for (const listener of listeners) listener();
};

const isSignedOut = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (("status" in error && (error.status === 401 || error.status === 403)) ||
    ("_tag" in error &&
      (error._tag === "EnvironmentAuthInvalidError" ||
        error._tag === "EnvironmentScopeRequiredError" ||
        error._tag === "EnvironmentOperationForbiddenError")));

/** Asks for a new ticket every time, and never logs the address that carries it. */
async function connect(
  environmentId: EnvironmentId,
  signal: AbortSignal,
): Promise<SharedBrowserSocket> {
  const prepared = readPreparedConnection(environmentId);
  if (!prepared) throw new Error("Not connected to this machine.");
  const access = await executeAtomQuery(
    appAtomRegistry,
    connectionAtomRuntime.atom(
      resolveDeviceHubAccess({ prepared, hubBasePath: BROWSER_STREAM_PATH }),
    ),
    { reportFailure: false, reportDefect: false, signal },
  );
  if (access._tag === "Failure") {
    const error = squashAtomCommandFailure(access);
    throw isSignedOut(error) ? new SharedBrowserAccessEndedError() : new Error("No ticket.");
  }
  const url = new URL(access.value.wsBase);
  for (const [name, value] of Object.entries(access.value.query)) url.searchParams.set(name, value);
  return openSharedBrowserSocket(url, signal);
}

function deviceLabel(): string {
  const primary = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const label =
    primary === null
      ? undefined
      : appAtomRegistry.get(environmentPresentations.presentationAtom(primary))?.serverConfig
          ?.environment.label;
  return (label ?? "").replace(/\p{Cc}/gu, "").slice(0, 64) || "Another computer";
}

function saveFile(file: Blob, name: string): void {
  const url = URL.createObjectURL(file);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

type CreateClient = (threadRef: ScopedThreadRef) => SharedBrowserClient;
let createClient: CreateClient = (threadRef) =>
  new SharedBrowserClient({
    threadId: threadRef.threadId,
    label: deviceLabel(),
    appVersion: APP_VERSION.slice(0, 64),
    platform: "desktop",
    connect: (signal) => connect(threadRef.environmentId, signal),
    saveFile,
  });

/** Tests hand in a client on a pretend connection. */
export function setSharedBrowserClientFactoryForTests(factory: CreateClient): void {
  createClient = factory;
}

export function acquireSharedBrowser(threadRef: ScopedThreadRef): {
  readonly client: SharedBrowserClient;
  readonly release: () => void;
} {
  const key = scopedThreadKey(threadRef);
  let entry = entries.get(key);
  if (!entry) {
    const client = createClient(threadRef);
    entry = { client, users: 0, closing: null };
    entries.set(key, entry);
    client.subscribe(() => {
      const { cleared, tabs } = client.getState();
      if (cleared) accessEnded.add(key);
      else if (tabs !== null) accessEnded.delete(key);
    });
    client.start();
    announce();
  }
  const held = entry;
  held.users += 1;
  if (held.closing) clearTimeout(held.closing);
  held.closing = null;
  let released = false;
  return {
    client: held.client,
    release: () => {
      if (released) return;
      released = true;
      held.users -= 1;
      if (held.users > 0) return;
      held.closing = setTimeout(() => {
        entries.delete(key);
        held.client.stop();
        announce();
      }, LINGER_MS);
    },
  };
}

if (typeof window !== "undefined") {
  window.addEventListener("online", () => {
    for (const { client } of entries.values()) client.retryNow();
  });
  document.addEventListener("visibilitychange", () => {
    for (const { client } of entries.values()) client.setPageVisible(!document.hidden);
  });
}

const subscribeToEntries = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const NO_PROFILES: SharedBrowserState["profiles"] = [];
const noSubscription = () => () => {};

/** Keeps a connection for as long as the component is on screen. */
export function useSharedBrowserConnection(threadRef: ScopedThreadRef | null): void {
  const { environmentId, threadId } = threadRef ?? {};
  useEffect(() => {
    if (!environmentId || !threadId) return;
    return acquireSharedBrowser({ environmentId, threadId }).release;
  }, [environmentId, threadId]);
}

/** The connection someone else keeps, or null. Never opens one. */
export function useExistingSharedBrowser(threadRef: ScopedThreadRef | null): {
  readonly client: SharedBrowserClient | null;
  readonly state: SharedBrowserState | null;
} {
  const key = threadRef ? scopedThreadKey(threadRef) : null;
  const client = useSyncExternalStore(key === null ? noSubscription : subscribeToEntries, () =>
    key === null ? null : (entries.get(key)?.client ?? null),
  );
  const state = useSyncExternalStore(client?.subscribe ?? noSubscription, () =>
    client ? client.getState() : null,
  );
  return useMemo(() => ({ client, state }), [client, state]);
}

/**
 * The tabs on the thread's machine, or null while they are not known. Changes
 * only with the tab list or an agent starting and stopping, not with every
 * pointer move, so a whole chat can read it.
 */
export function useSharedBrowserTabs(threadRef: ScopedThreadRef | null): {
  readonly tabs: SharedBrowserState["tabs"];
  /** Access ended, so the server's saved list may not be shown either. */
  readonly cleared: boolean;
  readonly profiles: SharedBrowserState["profiles"];
  readonly agentTabIds: ReadonlySet<string>;
} {
  const key = threadRef ? scopedThreadKey(threadRef) : null;
  const client = useSyncExternalStore(key === null ? noSubscription : subscribeToEntries, () =>
    key === null ? null : (entries.get(key)?.client ?? null),
  );
  const subscribe = client?.subscribe ?? noSubscription;
  const tabs = useSyncExternalStore(subscribe, () => {
    const state = client?.getState();
    const kind = state?.connection.kind;
    const known = kind === "connected" || kind === "reconnecting" || state?.cleared;
    return known ? (state?.tabs ?? null) : null;
  });
  const cleared = useSyncExternalStore(
    client?.subscribe ?? subscribeToEntries,
    () => key !== null && accessEnded.has(key),
  );
  const profiles = useSyncExternalStore(
    subscribe,
    () => client?.getState().profiles ?? NO_PROFILES,
  );
  const agentTabs = useSyncExternalStore(subscribe, () =>
    Object.entries(client?.getState().controlByTabId ?? {})
      .flatMap(([tabId, { agent }]) => (agent === "idle" ? [] : [tabId]))
      .join("\n"),
  );
  return useMemo(
    () => ({
      tabs,
      cleared,
      profiles,
      agentTabIds: new Set(agentTabs === "" ? [] : agentTabs.split("\n")),
    }),
    [agentTabs, cleared, profiles, tabs],
  );
}

/** Opens a tab on the thread's machine. Says why when it could not. */
export async function openSharedBrowserTab(
  threadRef: ScopedThreadRef,
  profileId: string | null,
  /** As this app names the machine, until it introduces itself. */
  machineLabel: string,
): Promise<{ readonly tabId: string } | { readonly problem: string }> {
  const { client, release } = acquireSharedBrowser(threadRef);
  try {
    return { tabId: await client.openTab(null, profileId) };
  } catch {
    const { connection, machine } = client.getState();
    return { problem: newTabFailedText(connection, machine ?? machineLabel) };
  } finally {
    release();
  }
}

/** False when there is no connection to close it through. */
export function closeSharedBrowserTab(threadRef: ScopedThreadRef, tabId: string): boolean {
  return entries.get(scopedThreadKey(threadRef))?.client.closeTab(tabId) ?? false;
}
