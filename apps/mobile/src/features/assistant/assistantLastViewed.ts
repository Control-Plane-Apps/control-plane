import { File, Paths } from "expo-file-system";

// Fork-owned. When this phone last had the Assistant open and visible, per
// thread, so the welcome only covers Today after 6 h away (showsTodayHome).
// Web keeps the same value in localStorage. A small JSON file in the app's
// documents folder; reads are synchronous so the first frame already knows.

const FILE_NAME = "assistant-last-viewed.json";
const MAX_ENTRIES = 20;

let cache: Record<string, number> | null = null;

function storeFile(): InstanceType<typeof File> {
  return new File(Paths.document, FILE_NAME);
}

function load(): Record<string, number> {
  if (cache !== null) return cache;
  cache = {};
  try {
    const file = storeFile();
    if (file.exists) {
      const parsed: unknown = JSON.parse(file.textSync());
      if (parsed !== null && typeof parsed === "object") {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === "number" && Number.isFinite(value) && value > 0) {
            cache[key] = value;
          }
        }
      }
    }
  } catch {
    // A missing or unreadable file only means the message times count alone.
  }
  return cache;
}

export function readAssistantLastViewed(key: string): number | null {
  return load()[key] ?? null;
}

export function writeAssistantLastViewed(key: string, at: number): void {
  const entries = { ...load(), [key]: at };
  const kept = Object.entries(entries)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_ENTRIES);
  cache = Object.fromEntries(kept);
  try {
    storeFile().write(JSON.stringify(cache));
  } catch {
    // Device-local convenience. A failed write only affects the next open.
  }
}
