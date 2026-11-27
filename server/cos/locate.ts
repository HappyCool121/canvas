import { open } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { PROTOCOL } from "./protocol";

// While its control API runs, Chat On Steroids writes `endpoint.json` and a
// per-launch `token` to `control-api/` in its app-data folder.
export type Located = { port: number; token: string; directory: string };

// Electron names the folder after the app: "Chat On Steroids" when installed,
// "chat-on-steroids" when run from source. CANVAS_COS_DIR names the
// control-api folder itself.
export function cosDirectories(env: NodeJS.ProcessEnv = process.env, platform = process.platform, home = homedir()): string[] {
  if (env.CANVAS_COS_DIR?.trim()) return [path.resolve(env.CANVAS_COS_DIR.trim())];
  const base = platform === "darwin" ? path.join(home, "Library", "Application Support")
    : platform === "win32" ? env.APPDATA || path.join(home, "AppData", "Roaming")
    : env.XDG_CONFIG_HOME || path.join(home, ".config");
  return ["Chat On Steroids", "chat-on-steroids"].map(name => path.join(base, name, "control-api"));
}

async function readSmall(file: string, limit: number): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(file, "r");
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(buffer, 0, limit + 1, 0);
    return bytesRead > limit ? undefined : buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export type LocateResult =
  | { found: Located }
  | { missing: true }
  | { protocol: number };

// The first folder holding a readable endpoint and token. The token is only
// returned to the caller; it is never logged or written anywhere.
export async function locate(directories: string[]): Promise<LocateResult> {
  let protocol: number | undefined;
  for (const directory of directories) {
    const raw = await readSmall(path.join(directory, "endpoint.json"), 4096);
    if (raw === undefined) continue;
    let endpoint: { protocol?: unknown; port?: unknown };
    try { endpoint = JSON.parse(raw); } catch { continue; }
    const port = endpoint?.port;
    if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) continue;
    if (endpoint.protocol !== PROTOCOL) {
      if (typeof endpoint.protocol === "number") protocol = endpoint.protocol;
      continue;
    }
    // Endpoint first, then token: CoS writes the token before the endpoint.
    const token = (await readSmall(path.join(directory, "token"), 1024))?.trim();
    if (!token || !/^[A-Za-z0-9_-]{16,512}$/.test(token)) continue;
    return { found: { port: port as number, token, directory } };
  }
  return protocol !== undefined ? { protocol } : { missing: true };
}
