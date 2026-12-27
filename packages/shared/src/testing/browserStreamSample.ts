import {
  encodeBinary,
  sensitive,
  serverToOwner,
  serverToViewer,
  type BrowserPictureDetails,
  type BrowserServerToOwner,
  type BrowserServerToViewer,
  type BrowserStreamTab,
} from "../browserStream/index.ts";
import { SAMPLE_PICTURES, type SamplePictureName } from "./browserStreamPictures.ts";

export const SAMPLE_THREAD_ID = "thread-sample";
export const SAMPLE_TAB_ID = "tab-1";
export const SAMPLE_POPUP_TAB_ID = "tab-2";
export const SAMPLE_VIEWER_ID = "viewer-1";
export const SAMPLE_PAGE = { width: 480, height: 320 } as const;
/** Middle of each control on the sample sign-in page, in CSS pixels. */
export const SAMPLE_TARGETS = {
  email: { x: 170, y: 112 },
  password: { x: 170, y: 152 },
  signIn: { x: 100, y: 192 },
} as const;

export const samplePictureBytes = (name: SamplePictureName): Uint8Array =>
  Uint8Array.from(atob(SAMPLE_PICTURES[name]), (character) => character.charCodeAt(0));

export const samplePicture = (
  name: SamplePictureName,
  details: Pick<BrowserPictureDetails, "seq" | "view"> & Partial<BrowserPictureDetails>,
) => ({
  details: {
    type: "picture",
    threadId: SAMPLE_THREAD_ID,
    tabId: SAMPLE_TAB_ID,
    ...SAMPLE_PAGE,
    scale: name === "homeScrolledLow" ? 0.5 : 1,
    quality: name === "homeScrolledLow" ? "low" : name === "homeScrolledSharp" ? "sharp" : "normal",
    audience: "all",
    ...details,
  } satisfies BrowserPictureDetails,
  bytes: sensitive(samplePictureBytes(name)),
});

export const sampleTab = (changes: Partial<BrowserStreamTab> = {}): BrowserStreamTab => ({
  tabId: SAMPLE_TAB_ID,
  url: "https://boats.example.test/sign-in",
  title: "Paper Boat Club",
  loading: false,
  canGoBack: false,
  canGoForward: false,
  loadError: null,
  openerTabId: null,
  profileId: "default",
  ...changes,
});

export const SAMPLE_PROFILES = [
  { id: "default", name: "Default", kind: "persistent" },
  { id: "incognito", name: "Incognito", kind: "incognito" },
] as const;

/** One message exactly as a WebSocket would deliver it. */
export interface SampleStep {
  readonly atMs: number;
  readonly data: string | Uint8Array<ArrayBuffer>;
}

type ControlMessage = Extract<BrowserServerToViewer, { type: "control" }>;
export const sampleControl = (changes: Partial<ControlMessage> = {}): ControlMessage => ({
  type: "control",
  tabId: SAMPLE_TAB_ID,
  controller: { kind: "nobody" },
  watchers: [],
  takeover: "input",
  agent: "idle",
  hold: "none",
  holdEndsInMs: null,
  ...changes,
});

/**
 * Everything a viewer receives while a person signs in to a made-up site,
 * scrolls, answers a dialog, meets a pop-up and gets a download offer, and
 * another device then takes control. Ends with the socket still open.
 */
export const sampleForViewer = (): ReadonlyArray<SampleStep> => {
  const steps: SampleStep[] = [];
  const say = (atMs: number, message: BrowserServerToViewer) =>
    steps.push({ atMs, data: serverToViewer.encode(message) });
  const show = (atMs: number, ...picture: Parameters<typeof samplePicture>) =>
    steps.push({ atMs, data: encodeBinary(samplePicture(...picture)) });
  const tabs = (...list: ReadonlyArray<BrowserStreamTab>): BrowserServerToViewer => ({
    type: "tabs",
    tabs: list,
    profiles: SAMPLE_PROFILES,
  });
  const me = { kind: "viewer", viewerId: SAMPLE_VIEWER_ID, label: "Sample laptop" } as const;
  const tabId = SAMPLE_TAB_ID;
  const home = sampleTab({
    url: "https://boats.example.test/home",
    title: "Welcome",
    canGoBack: true,
  });

  say(0, {
    type: "welcome",
    version: 1,
    features: ["clipboard", "uploads", "downloads", "site-login", "low-quality"],
    machine: "Sample desktop",
    viewerId: SAMPLE_VIEWER_ID,
  });
  say(5, tabs(sampleTab()));
  say(6, sampleControl({ agent: "acting" }));
  say(7, { type: "pointer", tabId, by: "agent", x: 100, y: 192, pressed: false });
  show(20, "signIn", { seq: 1, view: 1 });

  // The person clicks the email field, and the agent has to wait.
  say(
    1000,
    sampleControl({ controller: me, agent: "waiting", hold: "person", holdEndsInMs: 10_000 }),
  );
  say(1005, {
    type: "focus",
    tabId,
    field: "email",
    area: { x: 60, y: 96, width: 220, height: 32 },
  });
  say(1006, { type: "cursor", tabId, cursor: "text" });
  show(1400, "emailTyped", { seq: 2, view: 1 });

  // The password field: longer wait, and only the button takes over.
  say(
    2000,
    sampleControl({
      controller: me,
      agent: "waiting",
      hold: "password",
      holdEndsInMs: 120_000,
      takeover: "button",
    }),
  );
  say(2005, {
    type: "focus",
    tabId,
    field: "password",
    area: { x: 60, y: 136, width: 220, height: 32 },
  });
  show(2500, "passwordTyped", { seq: 3, view: 1 });

  // Signed in: a new page, so `view` goes up.
  say(3000, tabs(sampleTab({ loading: true })));
  say(3200, tabs(home));
  say(3201, { type: "focus", tabId, field: "none", area: null });
  say(
    3202,
    sampleControl({ controller: me, agent: "waiting", hold: "person", holdEndsInMs: 9_800 }),
  );
  show(3250, "home", { seq: 4, view: 2 });

  // Scrolling on a slow line, then one sharp picture. Gaps in `seq` are normal.
  show(4000, "homeScrolledLow", { seq: 7, view: 2 });
  show(4400, "homeScrolledSharp", { seq: 8, view: 2 });

  say(5000, {
    type: "prompt",
    promptId: "prompt-1",
    tabId,
    origin: "https://boats.example.test",
    endsInMs: 60_000,
    prompt: {
      kind: "dialog",
      style: "prompt",
      message: "Name your boat",
      defaultText: sensitive("Driftwood"),
    },
  });
  say(6000, { type: "prompt-closed", promptId: "prompt-1", reason: "answered" });

  // A pop-up arrives as one more tab with an opener.
  const popup = sampleTab({
    tabId: SAMPLE_POPUP_TAB_ID,
    url: "https://harbor.example.test/allow",
    title: "Harbor Sign-in",
    openerTabId: tabId,
  });
  say(7000, tabs(home, popup));
  show(7050, "popup", { seq: 1, view: 1, tabId: SAMPLE_POPUP_TAB_ID });
  say(8000, tabs(home));

  say(9000, {
    type: "download",
    transferId: "download-1",
    tabId,
    name: sensitive("boat-plan.txt"),
    mime: "text/plain",
    size: 12,
  });

  // The hold ends, then another device takes over.
  say(13_000, sampleControl({ controller: me, agent: "acting" }));
  say(
    14_000,
    sampleControl({
      controller: { kind: "viewer", viewerId: "viewer-2", label: "Sample phone" },
      watchers: [{ viewerId: SAMPLE_VIEWER_ID, label: "Sample laptop" }],
      agent: "waiting",
      hold: "person",
      holdEndsInMs: 10_000,
    }),
  );
  say(15_000, { type: "ping", n: 1 });
  return steps;
};

/** What the owner receives for the same visit. The typed password is made up. */
export const sampleForOwner = (): ReadonlyArray<SampleStep> => {
  const steps: SampleStep[] = [];
  const say = (atMs: number, message: BrowserServerToOwner) =>
    steps.push({ atMs, data: serverToOwner.encode(message) });
  type FromViewer = Extract<BrowserServerToOwner, { type: "from-viewer" }>["message"];
  const from = { threadId: SAMPLE_THREAD_ID, viewerId: SAMPLE_VIEWER_ID };
  const tabId = SAMPLE_TAB_ID;
  const relay = (atMs: number, message: FromViewer) =>
    say(atMs, { type: "from-viewer", ...from, message });
  const click = (atMs: number, at: { readonly x: number; readonly y: number }, view: number) => {
    const shared = { kind: "pointer", ...at, view, modifiers: 0, button: "left" } as const;
    relay(atMs, {
      type: "input",
      tabId,
      event: { ...shared, phase: "down", buttons: 1, clickCount: 1 },
    });
    relay(atMs + 60, {
      type: "input",
      tabId,
      event: { ...shared, phase: "up", buttons: 0, clickCount: 1 },
    });
  };

  say(0, {
    type: "welcome",
    version: 1,
    features: ["clipboard", "uploads", "downloads", "site-login", "low-quality"],
    machine: "Sample desktop",
  });
  say(10, {
    type: "viewer-joined",
    ...from,
    label: "Sample laptop",
    platform: "macos",
    features: ["clipboard", "uploads", "downloads", "site-login", "low-quality"],
    quality: "normal",
  });
  relay(12, { type: "watch", tabId });
  relay(13, { type: "viewport", tabId, mode: "follow", ...SAMPLE_PAGE, scale: 1 });
  say(40, { type: "picture-ack", threadId: SAMPLE_THREAD_ID, tabId, seq: 1 });
  click(1000, SAMPLE_TARGETS.email, 1);
  relay(1200, {
    type: "input",
    tabId,
    event: { kind: "text", text: sensitive("robin@example.test"), replaceBefore: 0 },
  });
  click(2000, SAMPLE_TARGETS.password, 1);
  for (const [index, letter] of [..."not-real"].entries()) {
    for (const phase of ["down", "up"] as const) {
      relay(2100 + index * 40 + (phase === "up" ? 20 : 0), {
        type: "input",
        tabId,
        event: {
          kind: "key",
          phase,
          key: sensitive(letter),
          code: sensitive(letter === "-" ? "Minus" : `Key${letter.toUpperCase()}`),
          location: 0,
          repeat: false,
          modifiers: 0,
        },
      });
    }
  }
  click(2900, SAMPLE_TARGETS.signIn, 1);
  relay(3900, { type: "quality", mode: "low" });
  relay(3950, {
    type: "input",
    tabId,
    event: { kind: "wheel", x: 240, y: 160, dx: 0, dy: 120, view: 2, modifiers: 0 },
  });
  relay(5900, {
    type: "prompt-answer",
    promptId: "prompt-1",
    answer: { kind: "dialog", accept: true, text: sensitive("Driftwood II") },
  });
  relay(9100, { type: "download-accept", transferId: "download-1" });
  relay(12_900, { type: "let-agent-continue", tabId });
  say(13_900, { type: "viewer-left", ...from });
  return steps;
};
