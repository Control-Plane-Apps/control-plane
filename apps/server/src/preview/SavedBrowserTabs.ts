/**
 * Browser tabs kept on disk so a restart of the machine's app does not close them.
 *
 * Only the address, title and profile are kept. Incognito tabs never are, and anything in an
 * address that could sign someone in is removed before it is written.
 */
import {
  BrowserProfileId,
  INCOGNITO_BROWSER_PROFILE_ID,
  PreviewTabId,
  type PreviewSessionSnapshot,
} from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { writeFileStringAtomically } from "../atomicWrite.ts";

const MAX_TABS = 200;
const MAX_URL_LENGTH = 4_096;
const MAX_TITLE_LENGTH = 300;

const SavedTab = Schema.Struct({
  threadId: Schema.String,
  tabId: PreviewTabId,
  url: Schema.String,
  title: Schema.String,
  profileId: Schema.optionalKey(BrowserProfileId),
  updatedAt: Schema.String,
});
export type SavedTab = typeof SavedTab.Type;

const SavedTabsFile = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), tabs: Schema.Array(SavedTab) }),
);
const decodeFile = Schema.decodeUnknownEffect(SavedTabsFile);
const encodeFile = Schema.encodeEffect(SavedTabsFile);

const SECRET_NAME =
  /token|secret|passw|pwd|auth(?!or)|session|sess?id|sid$|sig$|signature|jwt|credential|ticket|otp|nonce|assertion|saml|invite|magic|^(code|state|key|sas|hash|h|k|t|pin)$|api.?key|access.?key/i;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const looksMixed = (value: string) => /\d/.test(value) && /[a-z]/i.test(value);
const looksOpaque = (value: string) => value.length >= 24 && !/\s/.test(value) && looksMixed(value);

/** A readable name such as `ten-tips-for-2026`, however long. */
const WORDS = /^([a-z]+|\d+)([-_.]([a-z]+|\d+))*$/i;
/** What follows one of these in a path is usually a code for one person. */
const CODE_FOLLOWS = /reset|token|invit|magic|verif|confirm|activat|passw|recover|one.?time/i;
/** Links in mails carry their code in the path, such as `/reset/<code>`. */
const pathHasSecret = (path: string) =>
  path.split("/").some((part, index, parts) => {
    if (CODE_FOLLOWS.test(parts[index - 1] ?? "") && part.length >= 6 && /\d/.test(part))
      return true;
    return part.length >= 20 && looksMixed(part) && !WORDS.test(part) && !UUID.test(part);
  });

/** Removes sign-in details from an address. Returns null when nothing safe is left to keep. */
export const withoutSecrets = (address: string): string | null => {
  if (!URL.canParse(address)) return null;
  const url = new URL(address);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (pathHasSecret(url.pathname)) return `${url.origin}/`;
  url.username = "";
  url.password = "";
  for (const name of new Set(url.searchParams.keys())) {
    const values = url.searchParams.getAll(name);
    if (SECRET_NAME.test(name) || values.some((v) => looksOpaque(v) && !UUID.test(v))) {
      url.searchParams.delete(name);
    }
  }
  // A plain in-page link or app route is kept. Sign-in pages return tokens in this part.
  if (/[=?&]/.test(url.hash) || looksOpaque(url.hash)) url.hash = "";
  return url.href.length <= MAX_URL_LENGTH ? url.href : null;
};

export const toSavedTabs = (
  snapshots: Iterable<PreviewSessionSnapshot>,
): ReadonlyArray<SavedTab> => {
  const tabs: SavedTab[] = [];
  for (const { navStatus, profileId, tabId, threadId, updatedAt } of snapshots) {
    if (navStatus._tag === "Idle" || profileId === INCOGNITO_BROWSER_PROFILE_ID) continue;
    const url = withoutSecrets(navStatus.url);
    if (url === null) continue;
    tabs.push({
      threadId,
      tabId,
      url,
      title: navStatus.title.slice(0, MAX_TITLE_LENGTH),
      ...(profileId === undefined ? {} : { profileId }),
      updatedAt,
    });
  }
  return tabs.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, MAX_TABS);
};

export interface SavedBrowserTabs {
  readonly load: Effect.Effect<ReadonlyArray<SavedTab>>;
  readonly save: (tabs: ReadonlyArray<SavedTab>) => Effect.Effect<void>;
}

/** Losing saved tabs is an inconvenience, so no failure here may stop the browser or the server. */
export const make = Effect.fn("SavedBrowserTabs.make")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return {
    load: fs.exists(filePath).pipe(
      Effect.flatMap((exists) =>
        exists
          ? fs.readFileString(filePath).pipe(
              Effect.flatMap(decodeFile),
              Effect.map((file) => file.tabs),
            )
          : Effect.succeed([]),
      ),
      Effect.option,
      Effect.flatMap(
        Option.match({
          // The cause can quote the file, so it is left out.
          onNone: () =>
            Effect.logWarning("saved browser tabs could not be read").pipe(Effect.as([])),
          onSome: (tabs) => Effect.succeed(tabs),
        }),
      ),
    ),
    save: (tabs) =>
      encodeFile({ version: 1, tabs }).pipe(
        Effect.flatMap((contents) =>
          writeFileStringAtomically({ filePath, contents, mode: 0o600 }),
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.catch(() => Effect.logWarning("browser tabs could not be saved")),
      ),
  } satisfies SavedBrowserTabs;
});
