import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

function createStorage(overrides: Partial<Storage> = {}): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => store.clear(),
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
    ...overrides,
  };
}

async function loadWithStorage(storage: Storage) {
  vi.stubGlobal("window", { localStorage: storage });
  vi.stubGlobal("localStorage", storage);
  return import("./useLocalStorage");
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
});

describe("local storage errors", () => {
  it("preserves read failure context", async () => {
    const cause = new Error("storage unavailable");
    const { getLocalStorageItem, LocalStorageOperationError } = await loadWithStorage(
      createStorage({
        getItem: () => {
          throw cause;
        },
      }),
    );

    try {
      getLocalStorageItem("read-key", Schema.String);
      expect.unreachable("expected the read to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(LocalStorageOperationError);
      expect(error).toMatchObject({
        operation: "read",
        storageKey: "read-key",
        cause,
      });
    }
  });

  it("retries when access to browser storage becomes available", async () => {
    const storage = createStorage();
    storage.setItem("read-key", JSON.stringify("saved value"));
    let blocked = true;
    vi.stubGlobal("window", {
      get localStorage() {
        if (blocked) throw new Error("storage unavailable");
        return storage;
      },
    });
    const { getLocalStorageItem, LocalStorageOperationError } = await import("./useLocalStorage");

    expect(() => getLocalStorageItem("read-key", Schema.String)).toThrow(
      LocalStorageOperationError,
    );
    blocked = false;
    expect(getLocalStorageItem("read-key", Schema.String)).toBe("saved value");
  });

  it.each(["", "not-json"])("preserves decode failure context for %j", async (value) => {
    const { getLocalStorageItem, LocalStorageOperationError } = await loadWithStorage(
      createStorage({ getItem: () => value }),
    );

    try {
      getLocalStorageItem("decode-key", Schema.String);
      expect.unreachable("expected decoding to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(LocalStorageOperationError);
      expect(error).toMatchObject({
        operation: "decode",
        storageKey: "decode-key",
        cause: expect.anything(),
      });
    }
  });

  it("preserves write failure context", async () => {
    const cause = new Error("storage quota exceeded");
    const { LocalStorageOperationError, setLocalStorageItem } = await loadWithStorage(
      createStorage({
        setItem: () => {
          throw cause;
        },
      }),
    );

    try {
      setLocalStorageItem("write-key", "value", Schema.String);
      expect.unreachable("expected the write to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(LocalStorageOperationError);
      expect(error).toMatchObject({
        operation: "write",
        storageKey: "write-key",
        cause,
      });
    }
  });

  it("preserves removal failure context", async () => {
    const cause = new Error("storage unavailable");
    const { LocalStorageOperationError, removeLocalStorageItem } = await loadWithStorage(
      createStorage({
        removeItem: () => {
          throw cause;
        },
      }),
    );

    try {
      removeLocalStorageItem("remove-key");
      expect.unreachable("expected the removal to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(LocalStorageOperationError);
      expect(error).toMatchObject({
        operation: "remove",
        storageKey: "remove-key",
        cause,
      });
    }
  });
});

describe("Control Plane preference compatibility", () => {
  const shared = "t3code:workspace-zoom-level";
  const current = "control-plane:workspace-zoom-level";

  it("reads standalone preferences and gives a rollback client priority without overwriting either value", async () => {
    const storage = createStorage();
    const { getLocalStorageItem } = await loadWithStorage(storage);
    storage.setItem(current, "2");
    expect(getLocalStorageItem(shared, Schema.Finite)).toBe(2);
    expect(storage.getItem(shared)).toBeNull();
    storage.setItem(shared, "1");
    expect(getLocalStorageItem(shared, Schema.Finite)).toBe(1);
    expect(storage.getItem(current)).toBe("2");
    storage.removeItem(shared);
    expect(getLocalStorageItem(shared, Schema.Finite)).toBeNull();
  });

  it("honors rollback writes and resets, then clears both copies on a local reset", async () => {
    const storage = createStorage();
    const { getLocalStorageItem, setLocalStorageItem, removeLocalStorageItem } =
      await loadWithStorage(storage);
    setLocalStorageItem(shared, 2, Schema.Finite);
    expect(storage.getItem(shared)).toBe("2");
    expect(storage.getItem(current)).not.toBeNull();
    storage.setItem(shared, "1");
    expect(getLocalStorageItem(shared, Schema.Finite)).toBe(1);
    storage.removeItem(shared);
    expect(getLocalStorageItem(shared, Schema.Finite)).toBeNull();
    setLocalStorageItem(shared, 3, Schema.Finite);
    removeLocalStorageItem(shared);
    expect(storage.length).toBe(0);
  });

  it("does not undo a concurrent reset between writes", async () => {
    const storage = createStorage();
    const write = storage.setItem;
    storage.setItem = (key, value) => {
      if (key === current) storage.removeItem(shared);
      write(key, value);
    };
    const { getLocalStorageItem, setLocalStorageItem } = await loadWithStorage(storage);
    setLocalStorageItem(shared, 2, Schema.Finite);
    expect(getLocalStorageItem(shared, Schema.Finite)).toBeNull();
  });

  it("preserves the last committed preference across quota failures", async () => {
    const storage = createStorage();
    const { getLocalStorageItem, setLocalStorageItem } = await loadWithStorage(storage);
    setLocalStorageItem(shared, 1, Schema.Finite);
    const write = storage.setItem;
    let failed = shared;
    storage.setItem = (key, value) => {
      if (key === failed) throw new Error("quota");
      write(key, value);
    };
    expect(() => setLocalStorageItem(shared, 2, Schema.Finite)).toThrow();
    expect(getLocalStorageItem(shared, Schema.Finite)).toBe(1);
    failed = current;
    setLocalStorageItem(shared, 3, Schema.Finite);
    expect(getLocalStorageItem(shared, Schema.Finite)).toBe(3);
    storage.removeItem(shared);
    expect(getLocalStorageItem(shared, Schema.Finite)).toBeNull();
  });

  it("keeps the shared value on failed removal", async () => {
    const storage = createStorage();
    const { getLocalStorageItem, setLocalStorageItem, removeLocalStorageItem } =
      await loadWithStorage(storage);
    setLocalStorageItem(shared, 2, Schema.Finite);
    const remove = storage.removeItem;
    storage.removeItem = (key) => {
      if (key === shared) throw new Error("denied");
      remove(key);
    };
    expect(() => removeLocalStorageItem(shared)).toThrow();
    expect(getLocalStorageItem(shared, Schema.Finite)).toBe(2);
  });

  it("leaves unrelated durable keys alone", async () => {
    const storage = createStorage();
    const { setLocalStorageItem } = await loadWithStorage(storage);
    setLocalStorageItem("t3code:composer-drafts:v1", "draft", Schema.String);
    expect(storage.length).toBe(1);
    expect(storage.getItem("t3code:composer-drafts:v1")).toBe('"draft"');
  });
});
