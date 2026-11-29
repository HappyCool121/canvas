import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

// Files that hold credentials: owned by this user and closed to everyone else.
// False when a path isn't the expected kind or others may use it; a missing
// path throws ENOENT.
export function isPrivate(filename: string, directory = false) {
  const stat = lstatSync(filename);
  return !((directory ? !stat.isDirectory() : !stat.isFile()) ||
    (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o077))));
}

// Replaces `file` atomically with an owner-only copy of `text`.
export function writePrivate(directory: string, file: string, text: string) {
  const temp = path.join(directory, `.${randomUUID()}.tmp`);
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, file);
    // Persist the rename where directory fsync is supported.
    if (process.platform !== "win32") {
      try {
        const parent = openSync(directory, "r");
        try { fsyncSync(parent); } finally { closeSync(parent); }
      } catch { /* The atomic replacement has already committed. */ }
    }
  } finally {
    try { rmSync(temp, { force: true }); } catch { /* Private temporary file. */ }
  }
}
