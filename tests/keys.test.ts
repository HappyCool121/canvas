import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { openKeyStore } from "../server/keys";

const posix = process.platform !== "win32";
const temp = async (t: { after: (fn: () => Promise<void>) => void }) => {
  const root = await mkdtemp(path.join(tmpdir(), "canvas-keystore-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return path.join(root, "Canvas-keys");
};

test("remembered keys are kept in an owner-only file, one entry at a time", async (t) => {
  const directory = await temp(t);
  const store = openKeyStore(directory);
  if (posix) assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.deepEqual(store.entries(), {});
  store.set("deepseek", { key: "sk-synthetic-a-key", baseUrl: "https://api.deepseek.com" });
  // Another Canvas process's store sees it, and its own change keeps the rest.
  const other = openKeyStore(directory);
  other.set("openai", { key: "sk-synthetic-b-key", baseUrl: "https://api.openai.com/v1" });
  store.remove("deepseek");
  store.remove("missing");
  assert.deepEqual(other.entries(), { openai: { key: "sk-synthetic-b-key", baseUrl: "https://api.openai.com/v1" } });
  const file = path.join(directory, "keys.json");
  if (posix) assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { version: 1, keys: other.entries() });
});

test("entries that aren't a key and an address are skipped; an unreadable file is refused", async (t) => {
  const directory = await temp(t);
  const file = path.join(directory, "keys.json");
  openKeyStore(directory);
  await writeFile(file, JSON.stringify({ version: 1, keys: {
    deepseek: { key: "sk-synthetic-a-key", baseUrl: "https://api.deepseek.com", extra: true },
    openai: { key: 42, baseUrl: "https://api.openai.com/v1" },
    groq: "sk-synthetic",
  } }), { mode: 0o600 });
  assert.deepEqual(openKeyStore(directory).entries(), { deepseek: { key: "sk-synthetic-a-key", baseUrl: "https://api.deepseek.com" } });
  for (const text of ["not json", JSON.stringify({ version: 2, keys: {} }), JSON.stringify({ version: 1, keys: [] })]) {
    await writeFile(file, text, { mode: 0o600 });
    assert.throws(() => openKeyStore(directory), text);
  }
});

test("a key file or folder other users can open is refused", { skip: !posix }, async (t) => {
  const directory = await temp(t);
  const store = openKeyStore(directory);
  store.set("deepseek", { key: "sk-synthetic-a-key", baseUrl: "https://api.deepseek.com" });
  const file = path.join(directory, "keys.json");
  await chmod(file, 0o644);
  assert.throws(() => openKeyStore(directory));
  assert.throws(() => store.entries());
  assert.throws(() => store.set("openai", { key: "sk-synthetic-b-key", baseUrl: "https://api.openai.com/v1" }));
  await chmod(file, 0o600);
  await chmod(directory, 0o755);
  assert.throws(() => openKeyStore(directory));
  await chmod(directory, 0o700);
  assert.deepEqual(Object.keys(openKeyStore(directory).entries()), ["deepseek"]);
});
