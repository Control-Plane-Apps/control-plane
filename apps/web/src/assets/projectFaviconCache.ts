import {
  createProjectFaviconCache,
  createProjectFaviconImageLoader,
  PROJECT_FAVICON_MAX_DATA_URL_LENGTH,
  PROJECT_FAVICON_THUMBNAIL_SIZE,
} from "@cp/client-runtime/project-favicon-cache";

import {
  isPendingMark,
  openSaved,
  sealSaved,
  signInMark,
} from "../environments/primary/signInMark";

const DATABASE_NAME = "t3code:project-favicons";
const DATABASE_VERSION = 2;
const STORE_NAME = "images";
let database: Promise<IDBDatabase> | undefined;

function openDatabase() {
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("upgradeneeded", () => {
      for (const name of request.result.objectStoreNames) {
        if (name !== STORE_NAME) request.result.deleteObjectStore(name);
      }
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    });
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
    request.addEventListener("blocked", () => reject(new Error("Project icon cache is blocked.")));
  }));
}

function completed(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
    transaction.addEventListener("error", () => reject(transaction.error));
  });
}

async function withStore<A>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A> | void,
) {
  const transaction = (await openDatabase()).transaction(STORE_NAME, mode);
  const request = use(transaction.objectStore(STORE_NAME));
  await completed(transaction);
  return request?.result;
}

/** The saved icon, or null unless it was saved under this page's sign-in. */
function openIcon(saved: unknown): unknown {
  const icon = openSaved(signInMark.page, saved);
  return icon === null ? null : JSON.parse(icon);
}

/**
 * Removes icons no page can show again: those of an earlier sign-in and those
 * saved before icons had one. The mark is read in the same step as the removal,
 * so a page that is no longer current never removes a newer sign-in's icons.
 */
async function removeUnreadableIcons() {
  await withStore("readwrite", (store) => {
    const keys = store.getAllKeys();
    const saved = store.getAll();
    saved.addEventListener("success", () => {
      if (isPendingMark(signInMark.page) || !signInMark.isCurrent()) return;
      keys.result.forEach((key, index) => {
        if (openSaved(signInMark.page, saved.result[index]) === null) store.delete(key);
      });
    });
  });
}

/** Rasterizes a bitmap that is too large to inline, retrying at half size. */
async function downscaleProjectFavicon(
  image: { readonly mimeType: string; readonly bytes: Uint8Array<ArrayBuffer> },
  signal: AbortSignal,
) {
  const bitmap = await createImageBitmap(new Blob([image.bytes], { type: image.mimeType }));
  try {
    signal.throwIfAborted();
    const canvas = document.createElement("canvas");
    for (const size of [PROJECT_FAVICON_THUMBNAIL_SIZE, PROJECT_FAVICON_THUMBNAIL_SIZE / 2]) {
      const scale = Math.min(1, size / bitmap.width, size / bitmap.height);
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Canvas is unavailable.");
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL("image/webp", 0.85);
      if (dataUrl.length <= PROJECT_FAVICON_MAX_DATA_URL_LENGTH) return dataUrl;
    }
    throw new Error("Project icon thumbnail exceeds the cache limit.");
  } finally {
    bitmap.close();
  }
}

export const projectFaviconCache = createProjectFaviconCache({
  storage: {
    list: async () => {
      const saved = (await withStore("readonly", (store) => store.getAll())) ?? [];
      const icons = saved.map(openIcon).filter((icon) => icon !== null);
      // Not awaited: saved chats wait for this list. A failed removal runs again on the next load.
      if (icons.length < saved.length) removeUnreadableIcons().catch(() => {});
      return icons;
    },
    put: async (key, entry) => {
      // Nobody could open it later, and it would replace an icon of the sign-in that may stand again.
      if (isPendingMark(signInMark.page)) return;
      const icon = sealSaved(signInMark.page, JSON.stringify(entry));
      await withStore("readwrite", (store) => store.put(icon, key));
    },
    remove: async (key) => {
      await withStore("readwrite", (store) => store.delete(key));
    },
  },
  load: createProjectFaviconImageLoader({ downscale: downscaleProjectFavicon }),
});
