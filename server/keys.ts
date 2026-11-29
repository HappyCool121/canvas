import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isPrivate, writePrivate } from "./private-file";
import { defaultDataDir } from "./workspace";

// API keys the person chose to remember on this computer. They live in an
// owner-only file next to, never inside, the Canvas data folder, so they stay
// out of canvases, preferences and exports. Keys are never logged or returned.
export type StoredKey = { key: string; baseUrl: string };
export type KeyStore = {
  readonly directory: string;
  entries(): Record<string, StoredKey>;
  set(id: string, entry: StoredKey): void;
  remove(id: string): void;
};
type Stored = { version: 1; keys: Record<string, StoredKey> };

export function defaultKeysDir() {
  return defaultDataDir(process.platform, {}) + "-keys";
}

export function openKeyStore(directory = defaultKeysDir()): KeyStore {
  const file = path.join(directory, "keys.json");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!isPrivate(directory, true)) throw new Error("The key folder is open to other users.");
  // Entries that aren't a key and an address are dropped; the rest is kept.
  const read = (): Record<string, StoredKey> => {
    let text: string;
    try {
      if (!isPrivate(file)) throw new Error("The key file is open to other users.");
      text = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    const value = JSON.parse(text) as Partial<Stored>;
    if (!value || typeof value !== "object" || value.version !== 1 || !value.keys || typeof value.keys !== "object" || Array.isArray(value.keys))
      throw new Error("The key file is not readable.");
    const keys: Record<string, StoredKey> = {};
    for (const [id, entry] of Object.entries(value.keys)) {
      if (entry && typeof entry === "object" && typeof entry.key === "string" && typeof entry.baseUrl === "string")
        keys[id] = { key: entry.key, baseUrl: entry.baseUrl };
    }
    return keys;
  };
  const write = (keys: Record<string, StoredKey>) =>
    writePrivate(directory, file, JSON.stringify({ version: 1, keys } satisfies Stored));
  read();
  return {
    directory,
    entries: read,
    // Each change rereads the file, so another Canvas process's keys are kept.
    set(id, entry) {
      write({ ...read(), [id]: { key: entry.key, baseUrl: entry.baseUrl } });
    },
    remove(id) {
      const keys = read();
      if (!Object.hasOwn(keys, id)) return;
      delete keys[id];
      write(keys);
    },
  };
}
