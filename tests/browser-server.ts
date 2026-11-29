// Test-only server. Production has no mock mode or test endpoints.
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import path from "node:path";
import express from "express";
import { createApp } from "../server/app";
import { createChatGPTPlan } from "../server/chatgpt-plan";
import { createCoSBridge } from "../server/cos";
import { completed, events, planFixture } from "./plan-fixture";
import { fakeCoS, type FakeCoS } from "./cos-fixture";
import type { EnvConnection } from "../server/config";
import { openKeyStore } from "../server/keys";
import catalog from "../shared/catalog.json" with { type: "json" };
import { SUMMARY_PROMPT } from "../shared/graph";
import { TRANSCRIBE_PROMPT } from "../shared/transcripts";

const markdown = [
  "# A little room to explore",
  "",
  "A **clear answer** with *a new direction* and `inline code`.",
  "",
  "> Follow your curiosity.",
  "",
  "- First idea",
  "  - A nested idea",
  "- Second idea",
  "",
  "| Thought | Direction |",
  "| --- | --- |",
  "| Branch | Explore |",
  "",
  "[A useful link](https://example.com)",
  "",
  "```js",
  'const thought = "a new path";',
  "```",
  "",
  "~~~python",
  'print("another thought")',
  "~~~",
  "",
  "```text",
  "a".repeat(200),
  "```",
  "",
  "<script>window.__markdownExecuted = true</script>",
  '<img src=x onerror="window.__markdownExecuted = true">',
];
// An answer with the drawings a user reported, one bare between lines of text
// and one in a ```svg block, and an SVG that tries to run script.
const svgAnswer = [
  "Here is the diagram:",
  '<svg viewBox="0 0 100 85" width="100%" xmlns="http://www.w3.org/2000/svg"><circle cx="50" cy="56" r="13" fill="#64748b" fill-opacity=".15" stroke="currentColor" /><path d="M42 45 C10 5 90 5 58 45" fill="none" stroke="#3b82f6" stroke-width="2" /><path d="M58 36L58 45L66 41" stroke="#3b82f6" fill="none" stroke-width="2" /><text x="50" y="61" fill="currentColor" font-size="14" text-anchor="middle">a</text></svg>',
  "The loop returns to a.",
  "",
  '<svg viewBox="0 0 10 10" onload="window.__svgExecuted = true"><script>window.__svgExecuted = true</script><rect width="10" height="10" fill="#3b82f6"/></svg>',
  "",
  "**Symmetry**",
  "",
  "```svg",
  '<svg viewBox="0 0 320 95" width="100%" xmlns="http://www.w3.org/2000/svg"><rect x="8" y="28" width="92" height="38" rx="6" stroke="currentColor" stroke-opacity=".5" fill="none" /><rect x="220" y="28" width="92" height="38" rx="6" stroke="currentColor" stroke-opacity=".5" fill="none" /><text x="54" y="51" font-size="14" fill="currentColor" text-anchor="middle">(a,b)</text><text x="266" y="51" font-size="14" fill="currentColor" text-anchor="middle">(x,y)</text><path d="M105 36 H214 M208 30 L214 36 L208 42" stroke="#2563eb" fill="none" stroke-width="1.5" /><path d="M214 59 H105 M111 53 L105 59 L111 65" stroke="#16a34a" fill="none" stroke-width="1.5" /><text x="160" y="25" font-size="13" fill="#2563eb" text-anchor="middle">× c</text><text x="160" y="78" font-size="13" fill="#16a34a" text-anchor="middle">× 1/c</text></svg>',
  "```",
].join("\n");
const attempts = new Map<string, number>();
// Requests to read an attachment, and how many of the next ones fail.
const transcribing = { calls: 0, fail: 0 };
// The latest chat request a provider received, for assertions about what was sent.
let lastChat: unknown;
const website = [
  "Here is a small page.",
  "",
  "```html",
  "<!doctype html><html><head><title>Demo</title></head><body><h1 id=\"title\">Hello site</h1></body></html>",
  "```",
  "",
  "```css",
  "h1 { color: rgb(200, 0, 0); }",
  "```",
  "",
  "```js",
  "document.getElementById('title').dataset.ran = 'yes';",
  "```",
].join("\n");
// Model lists: DeepSeek's two models, and the first few of OpenAI's catalog.
const listed: Record<string, string[]> = {
  "api.deepseek.com": ["deepseek-flash", "deepseek-v4-pro"],
  "api.openai.com": Object.keys(catalog.providers.openai).slice(0, 3),
};
const fetcher: typeof fetch = async (_url, init) => {
  if (String(_url).endsWith("/user/balance")) return Response.json({ is_available: true, balance_infos: [] });
  if (String(_url).endsWith("/files")) return Response.json({ id: `file-api-${crypto.randomUUID()}`, expires_at: Math.floor(Date.now()/1000)+86400 });
  if (String(_url).endsWith("/models")) return Response.json({ data: (listed[new URL(String(_url)).host] ?? []).map((id) => ({ id })) });
  const body = JSON.parse(init?.body as string);
  if (body.messages[0]?.content === TRANSCRIBE_PROMPT) {
    const call = ++transcribing.calls;
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (transcribing.fail > 0) {
      transcribing.fail--;
      return new Response("{}", { status: 500 });
    }
    return Response.json({
      model: body.model,
      choices: [{ message: { content: `# Read page ${call}\n\nA small synthetic screenshot.` }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1100, completion_tokens: 20 },
    });
  }
  lastChat = body;
  const content = body.messages.at(-1).content as
    | string
    | { type: string; text?: string }[];
  const images = Array.isArray(content)
    ? content.filter((part) => ["image_url", "file"].includes(part.type)).length
    : 0;
  const last = Array.isArray(content)
    ? content.map((part) => part.text ?? "").join(" ").trim() ||
      `image-only-${images}`
    : content;
  const count = (attempts.get(last) || 0) + 1;
  attempts.set(last, count);
  if (last.includes("retry-test") && count === 1)
    return new Response("{}", { status: 429 });
  const summary = last === SUMMARY_PROMPT;
  // Summaries of a conversation that mentions summary-fail-test always fail.
  if (summary && JSON.stringify(body.messages).includes("summary-fail-test"))
    return new Response("{}", { status: 429 });
  const delay = last.includes("slow-test") || (summary && JSON.stringify(body.messages).includes("slow-test")) ? 1800 : 80;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, delay);
    init?.signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });
  const reply = last.includes("svg-test") ? svgAnswer : last.includes("website-test") ? website :
    markdown.join("\n") +
    "\n\n" +
    last +
    (images ? `\n\nI can see ${images} image(s).` : "") +
    `\n\nAnswered by ${body.model}.`;
  return Response.json({
    model: body.model,
    choices: [
      {
        message: { content: reply },
        finish_reason: last.includes("truncate-test") ? "length" : "stop",
      },
    ],
    // Deterministic synthetic usage so the context meter can be checked.
    usage: {
      prompt_tokens: 100 * body.messages.length + 1024 * images,
      completion_tokens: 250,
      ...(last === "Branch with cached tokens" ? {
        prompt_cache_hit_tokens: 150,
        prompt_cache_miss_tokens: 150,
      } : {}),
    },
  });
};
const port = Number(process.env.PORT || 3317);
if (!process.env.CANVAS_DATA_DIR) throw new Error("Browser tests require isolated temporary storage.");
const app = express();
let run = 0;
// Fixtures start connected to DeepSeek, as with DEEPSEEK_API_KEY in .env,
// unless reset with ?key=none.
// ?cos=1 adds a stand-in Chat On Steroids, not yet connected in the app.
let cos: FakeCoS | undefined;
// `restart` reopens that run's folders, with no .env connection, as a restart would.
const freshApp = (connected = true, withPlan = false, steroids?: FakeCoS, restart?: number) => {
  const id = restart ?? ++run;
  let retried = false;
  const chatGPTPlan = withPlan ? createChatGPTPlan({
    directory: path.join(process.env.CANVAS_DATA_DIR!, `plan-${id}`),
    fetcher: planFixture({
      generate(account, body) {
        const last = body.input.at(-1).content;
        if (last === "plan-retry-first" && !retried) {
          retried = true;
          return events({ type: "response.incomplete", response: { status: "incomplete" } });
        }
        if (last === "plan-limited" && account === "a") {
          return events({ type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded" } } });
        }
        return events(completed(`Answer billed to ${account}`));
      },
    }).fetcher,
  }) : undefined;
  return createApp({
    fetcher, chatGPTPlan,
    ...(steroids ? { cos: createCoSBridge({ directories: [steroids.directory], pollMs: 50, streamMs: 5_000, imageMs: 2_000, settleMs: 50 }) } : {}),
    connections: connected ? [{ id: "deepseek", key: "sk-synthetic-browser-test", baseUrl: "https://api.deepseek.com" } satisfies EnvConnection] : [],
    dataDir: path.join(process.env.CANVAS_DATA_DIR!, `run-${id}`),
    // Each run remembers keys in its own folder, never the real key file.
    keys: openKeyStore(path.join(process.env.CANVAS_DATA_DIR!, `keys-${id}`)),
  });
};
let testApp = freshApp();
const fixtures = new Map([[String(run), testApp]]);
app.post("/test/reset", async (req, res) => {
  await cos?.close();
  cos = req.query.cos === "1" ? await fakeCoS() : undefined;
  // Closing contexts may still send saves. Keep each context on its own
  // repository even when a late request arrives after the next fixture opens.
  testApp = freshApp(req.query.key !== "none", req.query.plan === "1", cos);
  fixtures.set(String(run), testApp);
  res.json({ ok: true, run });
});
// The same run's server started again: remembered keys reconnect, session keys don't.
app.post("/test/restart", (req, res) => {
  const id = Number(req.get("X-Canvas-Test-Run") || run);
  const restarted = freshApp(false, false, undefined, id);
  fixtures.set(String(id), restarted);
  if (id === run) testApp = restarted;
  res.json({ ok: true, run: id });
});
app.get("/test/last-chat", (_req, res) => res.json(lastChat ?? null));
app.get("/test/transcribe", (_req, res) => res.json(transcribing));
app.post("/test/transcribe/fail", (req, res) => { transcribing.fail = Number(req.query.count ?? 1); res.json(transcribing); });
// What the stand-in Chat On Steroids was asked to send, and control over its answers.
app.get("/test/cos/posts", (_req, res) =>
  res.json(cos?.requests.filter(r => r.method === "POST" && r.path === "/v1/inputs").map(r => r.body) ?? []));
app.get("/test/cos/staged", (_req, res) =>
  res.json([...(cos?.staged.values() ?? [])].map(({ name, bytes }) => ({ name, size: bytes.length }))));
// The next answers generate images (`?count=&shell=new&text=1`), as `cos-fixture.ts`'s ImageTurn says; `?off=1` stops it.
app.post("/test/cos/image", (req, res) => {
  if (cos) cos.behavior.image = req.query.off ? null : {
    count: Number(req.query.count ?? 1), shell: req.query.shell === "new" ? "new" : "classic", text: req.query.text === "1",
  };
  res.json({ ok: true });
});
app.post("/test/cos/hold", (_req, res) => { if (cos) cos.behavior.reply = () => null; res.json({ ok: true }); });
app.post("/test/cos/release", (_req, res) => {
  if (cos) {
    for (const input of cos.inputs) cos.release(input.id);
    cos.behavior.reply = (text) => `Answer to: ${text.split("\n").at(-1)}`;
  }
  res.json({ ok: true });
});
app.use((req, res, next) => (fixtures.get(req.get("X-Canvas-Test-Run") || "") || testApp)(req, res, next));
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
app.use(express.static(path.join(root, "dist")));
app.get("/{*path}", (_req, res) =>
  res.sendFile(path.join(root, "dist", "index.html")),
);
const server = createServer(app);
server.listen(port, "127.0.0.1", () =>
  console.log("Test server ready"),
);
