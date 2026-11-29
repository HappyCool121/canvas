import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import path from "node:path";
import express from "express";
import { createChatGPTPlan } from "./chatgpt-plan";
import { createCoSBridge } from "./cos";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { defaultKeysDir, openKeyStore, type KeyStore } from "./keys";
import { presetById } from "../shared/providers";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { port, connections } = loadConfig();
const chatGPTPlan = createChatGPTPlan();
// Chat On Steroids stays untouched until it is connected in the provider dialog.
const cos = createCoSBridge();
// Keys remembered in the app, in an owner-only file outside the data folder.
let keys: KeyStore | undefined;
try { keys = openKeyStore(); } catch {
  console.warn(`Canvas could not open its private key file in ${defaultKeysDir()}; keys entered in the app will last for this session only.`);
}
const app = createApp({ connections, chatGPTPlan, cos, keys });
const server = createServer(app);
if (process.argv.includes("--production")) {
  app.use(express.static(path.join(root, "dist")));
  app.get("/{*path}", (_req, res) =>
    res.sendFile(path.join(root, "dist", "index.html")),
  );
} else {
  const { createServer: createViteServer } = await import("vite");
  const vite = await createViteServer({
    root,
    server: { middlewareMode: true, hmr: { server } },
    appType: "spa",
  });
  app.use(vite.middlewares);
}
// Answers aren't streamed, and reasoning models can take minutes. This bounds
// receiving a request, not how long its answer may take.
server.requestTimeout = 315_000;
// Names only: keys are never logged.
const names = (ids: string[]) => ids.flatMap((id) => presetById(id)?.name ?? []).join(", ");
let remembered: string[] = [];
try { remembered = Object.keys(keys?.entries() ?? {}).filter((id) => presetById(id)); } catch { /* Reported when used. */ }
const fromEnv = connections.map((c) => c.id).filter((id) => !remembered.includes(id));
server.listen(port, "127.0.0.1", () =>
  console.log(
    `Canvas is ready at http://127.0.0.1:${port}` +
      (fromEnv.length || remembered.length
        ? `, connected to ${[
          ...(fromEnv.length ? [`${names(fromEnv)} from the environment`] : []),
          ...(remembered.length ? [`${names(remembered)} remembered on this computer`] : []),
        ].join(" and ")}.`
        : ". Open it and connect a provider."),
  ),
);
server.once("close", () => { void chatGPTPlan.close(); });
server.on("error", (error) => {
  console.error(
    (error as NodeJS.ErrnoException).code === "EADDRINUSE"
      ? `Port ${port} is in use. Try PORT=${port + 1} npm run dev.`
      : "Canvas could not start its local server.",
  );
  process.exitCode = 1;
});
