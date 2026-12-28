import { EnvironmentId } from "@cp/contracts";
import { createProjectFaviconCache } from "@cp/client-runtime/project-favicon-cache";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const environmentId = EnvironmentId.make("environment-1");
const target = { environmentId, cwd: "/work/app", faviconPath: null };
const otherTarget = { ...target, environmentId: EnvironmentId.make("environment-2") };
const iconUrl = (name: string) => `http://localhost/api/assets/token/${name}.svg`;

/** A promise that stays pending until the test resolves it. */
function makeGate() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The part of IndexedDB the icon cache uses, shared by every page of one test. */
function makeDatabase() {
  const records = new Map<string, unknown>();
  const control = { beforeWrite: async () => {} };
  const running = new Set<Promise<void>>();
  const transaction = (_store: string, mode: IDBTransactionMode) => {
    const queue: Array<() => void> = [];
    const request = (run: () => unknown) => {
      const result = Object.assign(new EventTarget(), { result: undefined as unknown });
      queue.push(() => {
        result.result = run();
        result.dispatchEvent(new Event("success"));
      });
      return result;
    };
    const store = {
      getAll: () => request(() => [...records.values()].map((value) => structuredClone(value))),
      getAllKeys: () => request(() => [...records.keys()]),
      put: (value: unknown, key: string) =>
        request(() => records.set(key, structuredClone(value)) && key),
      delete: (key: string) => request(() => void records.delete(key)),
    };
    const self = Object.assign(new EventTarget(), { error: null, objectStore: () => store });
    const run = (async () => {
      await (mode === "readwrite" ? control.beforeWrite() : undefined);
      for (let next = queue.shift(); next; next = queue.shift()) next();
      self.dispatchEvent(new Event("complete"));
    })();
    running.add(run);
    void run.finally(() => running.delete(run));
    return self;
  };
  const open = () => {
    const request = Object.assign(new EventTarget(), { result: { transaction } });
    queueMicrotask(() => request.dispatchEvent(new Event("success")));
    return request;
  };
  return { records, control, open, running };
}

let database: ReturnType<typeof makeDatabase>;
let loadIcon: ReturnType<typeof vi.fn>;

/** Loads the app again in the same browser, as a reload or another tab does. */
async function loadPage() {
  vi.resetModules();
  const { signInMark } = await import("../environments/primary/signInMark");
  const { projectFaviconCache } = await import("./projectFaviconCache");
  return { signInMark, icons: projectFaviconCache };
}

type Page = Awaited<ReturnType<typeof loadPage>>;

async function saveIcon(page: Page, icon = target) {
  await page.icons.resolve(icon, iconUrl("icon"), new AbortController().signal);
  await page.icons.flush();
}

beforeEach(() => {
  database = makeDatabase();
  const values = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    },
  });
  vi.stubGlobal("indexedDB", { open: database.open });
  loadIcon = vi.fn(
    async () => new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }),
  );
  vi.stubGlobal("fetch", loadIcon);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** What 0.0.149 saved for `target`: the icon itself, with no sign-in. */
const unmarkedIcon = {
  ...target,
  revision: "icon.svg",
  dataUrl: "data:image/svg+xml;base64,PHN2Zy8+",
};
const keyOf = (icon: typeof target) => JSON.stringify([icon.environmentId, icon.cwd, null]);

/** Waits until the page has nothing left to read or remove in the database. */
async function settled() {
  do {
    await Promise.all(database.running);
    await new Promise((resolve) => setImmediate(resolve));
  } while (database.running.size > 0);
}

describe("saved project icons", () => {
  it("do not show under another sign-in", async () => {
    const before = await loadPage();
    await saveIcon(before);
    before.signInMark.begin().accepted();

    const after = await loadPage();
    await after.icons.hydrate();

    expect(after.icons.peek(target)).toBeNull();
  });

  it("show at once under the same sign-in, without asking the server", async () => {
    await saveIcon(await loadPage());
    loadIcon.mockClear();

    const after = await loadPage();
    await after.icons.hydrate();

    expect(after.icons.peek(target)).toBe(unmarkedIcon.dataUrl);
    expect(loadIcon).not.toHaveBeenCalled();
  });

  it("do not show when they were saved without a sign-in", async () => {
    database.records.set(keyOf(target), unmarkedIcon);

    const page = await loadPage();
    await page.icons.hydrate();

    expect(page.icons.peek(target)).toBeNull();
  });

  it("do not show and are kept while a pairing code is being checked", async () => {
    const before = await loadPage();
    await saveIcon(before);
    const saved = new Map(database.records);
    const pairing = before.signInMark.begin();

    const during = await loadPage();
    await during.icons.hydrate();
    expect(during.icons.peek(target)).toBeNull();
    await settled();
    expect(database.records).toEqual(saved);

    pairing.refused();
    const after = await loadPage();
    await after.icons.hydrate();
    expect(after.icons.peek(target)).toBe(unmarkedIcon.dataUrl);
  });

  it.each(["accepted", "refused"] as const)(
    "leave nothing from a page loaded during a pairing that is then %s",
    async (outcome) => {
      const before = await loadPage();
      await saveIcon(before);
      const saved = new Map(database.records);
      const pairing = before.signInMark.begin();

      const during = await loadPage();
      await saveIcon(during);
      await saveIcon(during, otherTarget);
      expect(database.records).toEqual(saved);

      pairing[outcome]();
      const after = await loadPage();
      await after.icons.hydrate();
      expect(after.icons.peek(otherTarget)).toBeNull();
    },
  );

  it("are removed once they can no longer show, without holding up the saved chats", async () => {
    const before = await loadPage();
    await saveIcon(before);
    before.signInMark.begin().accepted();
    database.records.set(keyOf(otherTarget), { ...unmarkedIcon, ...otherTarget });
    const kept = { ...target, cwd: "/work/kept" };
    await saveIcon(await loadPage(), kept);
    await settled();
    database.records.set(keyOf(target), unmarkedIcon);
    const removal = makeGate();
    database.control.beforeWrite = () => removal.promise;

    const after = await loadPage();
    // Resolves although the removal is still held.
    await after.icons.hydrate();
    expect(after.icons.peek(kept)).toBe(unmarkedIcon.dataUrl);
    expect(database.records.size).toBe(2);

    removal.resolve();
    await settled();
    expect([...database.records.keys()]).toEqual([keyOf(kept)]);
  });

  it("of a new sign-in are not removed by a page of the earlier one", async () => {
    database.records.set(keyOf(target), unmarkedIcon);
    const removal = makeGate();
    database.control.beforeWrite = () => removal.promise;
    const before = await loadPage();
    await before.icons.hydrate();

    before.signInMark.begin().accepted();
    database.control.beforeWrite = async () => {};
    await saveIcon(await loadPage(), otherTarget);
    removal.resolve();
    await settled();

    expect(database.records.has(keyOf(otherTarget))).toBe(true);
  });

  it("are all gone after their machine is removed, those of an earlier sign-in too", async () => {
    const before = await loadPage();
    await saveIcon(before, { ...target, cwd: "/work/earlier" });
    before.signInMark.begin().accepted();
    const page = await loadPage();
    await saveIcon(page);
    await saveIcon(page, otherTarget);

    await page.icons.clearEnvironment(environmentId);
    await settled();

    expect(page.icons.peek(target)).toBeNull();
    expect([...database.records.keys()]).toEqual([keyOf(otherTarget)]);
  });

  it("are skipped and loaded again by 0.0.149, which reads the records as they are", async () => {
    await saveIcon(await loadPage());
    const put = vi.fn(async () => {});
    const older = createProjectFaviconCache({
      storage: { list: async () => [...database.records.values()], put, remove: async () => {} },
      load: async () => unmarkedIcon.dataUrl,
    });

    await older.hydrate();
    expect(older.peek(target)).toBeNull();
    await older.resolve(target, iconUrl("icon"), new AbortController().signal);

    expect(older.peek(target)).toBe(unmarkedIcon.dataUrl);
    expect(put).toHaveBeenCalledOnce();
  });
});
