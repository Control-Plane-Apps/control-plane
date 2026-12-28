/**
 * What the app and the live page inside the web view tell each other.
 *
 * Nothing a person types, pastes or answers ever crosses this line. The address
 * carries a connection ticket: hand it to the page, never print it.
 */

/** Why there is no address: signed out, refused for good, or not reached this time. */
export type AddressProblem = "sign-in" | "not-allowed" | "unreachable";

export interface LivePageSetup {
  readonly type: "setup";
  readonly threadId: string;
  /** How this device is named to other people watching. */
  readonly label: string;
  /** "iPhone", "iPad" or "device", used in sentences. */
  readonly device: string;
  readonly machine: string;
  readonly appVersion: string;
  readonly platform: "ios" | "android";
}

export type AppToPage =
  | LivePageSetup
  /** CSS custom properties, so the page follows the app's look. */
  | {
      readonly type: "theme";
      readonly dark: boolean;
      readonly colors: Readonly<Record<string, string>>;
    }
  | { readonly type: "address"; readonly request: number; readonly address: string }
  | {
      readonly type: "address-failed";
      readonly request: number;
      readonly reason: AddressProblem;
    }
  /**
   * "covered" hides the picture and keeps the connection, for a password sheet or
   * a file picker. "stopped" is the background: the connection ends.
   */
  | { readonly type: "presence"; readonly presence: "active" | "covered" | "stopped" }
  | { readonly type: "network"; readonly cellular: boolean }
  /** The app wrote this piece of a download, or could not. */
  | { readonly type: "file-written"; readonly transferId: string; readonly ok: boolean };

export type PageToApp =
  | { readonly type: "ready" }
  /** Each connection needs its own address. `renew` asks for a renewed sign-in first. */
  | { readonly type: "need-address"; readonly request: number; readonly renew: boolean }
  | {
      readonly type: "file-start";
      readonly transferId: string;
      readonly name: string;
      readonly mime: string;
    }
  | {
      readonly type: "file-piece";
      readonly transferId: string;
      readonly base64: string;
      readonly last: boolean;
    }
  | { readonly type: "file-cancel"; readonly transferId: string };

const PAGE_MESSAGE_TYPES = new Set<string>([
  "ready",
  "need-address",
  "file-start",
  "file-piece",
  "file-cancel",
] satisfies ReadonlyArray<PageToApp["type"]>);

/** null for anything the page did not send in this form. Never throws or quotes the input. */
export function parsePageMessage(data: string): PageToApp | null {
  try {
    const value = JSON.parse(data) as { type?: unknown } | null;
    return typeof value?.type === "string" && PAGE_MESSAGE_TYPES.has(value.type)
      ? (value as PageToApp)
      : null;
  } catch {
    return null;
  }
}
