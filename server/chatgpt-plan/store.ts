import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ApiError } from "../provider";
import { isPrivate, writePrivate } from "../private-file";
import { defaultDataDir } from "../workspace";

export type PlanTokens = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
};
export type PlanProfile = {
  id: string;
  clientId: string;
  subject: string;
  label: string;
  welcomed?: boolean;
  tokens?: PlanTokens;
  revoked?: boolean;
};
type Stored = {
  hostId: string;
  activeId?: string;
  profiles: PlanProfile[];
};

const storeError = () => new ApiError(503, "chatgpt_plan_store",
  "Canvas could not open its private ChatGPT plan store. Close other Canvas processes and check the folder permissions.");

export function openPlanStore(directory = defaultDataDir(process.platform, {}) + "-chatgpt-plan") {
  let lock: DatabaseSync | undefined;
  const file = path.join(directory, "accounts.json");
  const lockFile = path.join(directory, "lock.sqlite");
  const privatePath = (filename: string, directory = false) => {
    if (!isPrivate(filename, directory)) throw storeError();
  };
  function write(value: Stored) {
    try { writePrivate(directory, file, JSON.stringify(value)); } catch { throw storeError(); }
  }
  let value: Stored;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    privatePath(directory, true);
    try { closeSync(openSync(lockFile, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    privatePath(lockFile);
    // SQLite holds an OS file lock for the connection's lifetime, including
    // across process suspension. The OS releases it even after a crash.
    lock = new DatabaseSync(lockFile);
    lock.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
    try {
      privatePath(file);
      value = JSON.parse(readFileSync(file, "utf8"));
      if (typeof value.hostId !== "string" || !Array.isArray(value.profiles)) throw storeError();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      value = { hostId: `urn:uuid:${randomUUID()}`, profiles: [] };
      write(value);
    }
  } catch {
    lock?.close();
    throw storeError();
  }
  return {
    get value() { return value; },
    save(next: Stored) {
      write(next);
      value = next;
    },
    close() { lock.close(); },
  };
}
