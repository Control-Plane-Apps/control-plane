/**
 * Binary messages: pictures and file pieces.
 *
 *   bytes 0-1  "CB"
 *   byte  2    layout version, 1
 *   bytes 3-4  length of the details, big endian
 *   then       details as JSON, then the picture or file bytes
 */
import {
  BrowserStreamFormatError,
  Sensitive,
  flag,
  id,
  integer,
  messages,
  number,
  oneOf,
  orNull,
  variants,
  type TypeOf,
} from "./codec.ts";
import { BROWSER_STREAM_LIMITS } from "./protocol.ts";

const HEADER_BYTES = 5;
const MAX_DETAILS_BYTES = 4096;

const Details = variants("type", {
  /** A whole JPEG. There are no partial pictures, so any one can be skipped. */
  picture: {
    threadId: id(),
    tabId: id(),
    /** Goes up by at least 1 with every picture of the tab, across qualities. */
    seq: integer(0, Number.MAX_SAFE_INTEGER),
    /** Goes up when a new page loads or its size changes. Pointer events echo it. */
    view: integer(0, Number.MAX_SAFE_INTEGER),
    /** Page area in CSS pixels. Pointer positions use the same units. */
    width: integer(1, 3840),
    height: integer(1, 3840),
    /** Picture pixels for each CSS pixel. */
    scale: number(0.25, 4),
    /** "sharp" is the one good picture sent once the page is still. */
    quality: oneOf("normal", "sharp", "low"),
    /** Which viewers of the tab get it, by the mode they asked for. */
    audience: oneOf("all", "normal", "low"),
  },
  "file-chunk": {
    transferId: id(),
    /** Between server and owner: whose transfer. Between viewer and server: null. */
    viewerId: orNull(id()),
    offset: integer(0, BROWSER_STREAM_LIMITS.fileBytes),
    /** The last piece may be empty. */
    last: flag,
  },
});
type Details = TypeOf<typeof Details>;
export type BrowserPictureDetails = Extract<Details, { type: "picture" }>;
export type BrowserFileChunkDetails = Extract<Details, { type: "file-chunk" }>;

export interface BrowserStreamBinary<D extends Details = Details> {
  readonly details: D;
  readonly bytes: Sensitive<Uint8Array>;
}

const details = messages(Details, MAX_DETAILS_BYTES);
const refuse = (): never => {
  throw new BrowserStreamFormatError("bad-binary", "binary");
};

const checkBytes = (info: Details, bytes: Uint8Array): void => {
  if (info.type === "picture") {
    if (bytes.byteLength > BROWSER_STREAM_LIMITS.pictureBytes) refuse();
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) refuse();
    return;
  }
  if (bytes.byteLength > BROWSER_STREAM_LIMITS.fileChunkBytes) refuse();
  if (info.offset + bytes.byteLength > BROWSER_STREAM_LIMITS.fileBytes) refuse();
  if (bytes.byteLength === 0 && !info.last) refuse();
};

export const encodeBinary = (message: BrowserStreamBinary): Uint8Array<ArrayBuffer> => {
  const bytes = message.bytes.reveal();
  checkBytes(message.details, bytes);
  const head = new TextEncoder().encode(details.encode(message.details));
  if (head.byteLength > MAX_DETAILS_BYTES) refuse();
  const output = new Uint8Array(HEADER_BYTES + head.byteLength + bytes.byteLength);
  output.set([0x43, 0x42, 1, head.byteLength >> 8, head.byteLength & 0xff]);
  output.set(head, HEADER_BYTES);
  output.set(bytes, HEADER_BYTES + head.byteLength);
  return output;
};

/** The returned bytes share memory with the input. */
export const decodeBinary = (data: ArrayBuffer | Uint8Array): BrowserStreamBinary => {
  const input = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (input[0] !== 0x43 || input[1] !== 0x42 || input[2] !== 1) refuse();
  const headLength = ((input[3] ?? 0) << 8) | (input[4] ?? 0);
  const bodyStart = HEADER_BYTES + headLength;
  if (headLength > MAX_DETAILS_BYTES || input.byteLength < bodyStart) refuse();
  const head = new TextDecoder().decode(input.subarray(HEADER_BYTES, bodyStart));
  const info = details.decode(head);
  const bytes = input.subarray(bodyStart);
  checkBytes(info, bytes);
  return { details: info, bytes: new Sensitive(bytes) };
};
