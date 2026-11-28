import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../server/app";
import { createCoSBridge, TRUNCATED_NOTE } from "../server/cos";
import { cosDirectories, locate } from "../server/cos/locate";
import { createHash } from "node:crypto";
import { digest, followUpMessage, openingMessage, OPENING_NOTE } from "../server/cos/transcript";
import { MAX_TEXT } from "../server/cos/protocol";
import { ApiError } from "../server/provider";
import type { ChatMessage, ProvidersState } from "../shared/types";
import { fakeCoS, type FakeCoS } from "./cos-fixture";

const user = (content: string): ChatMessage => ({ role: "user", content });
const assistant = (content: string): ChatMessage => ({ role: "assistant", content });
const PNG = "data:image/png;base64,iVBORw0KGgo=";
const JPEG = "data:image/jpeg;base64,/9j/4AAQ";
const seeing = (content: string, ...images: string[]): ChatMessage => ({ role: "user", content, images });
const openingText = (messages: ChatMessage[]) => openingMessage(messages).text;
const followUpText = (messages: ChatMessage[]) => followUpMessage(messages).text;
const staging = (cos: FakeCoS) => cos.requests.filter(r => r.method === "POST" && r.path === "/v1/attachments").map(r => r.body!);
const uuid = () => crypto.randomUUID();
const bridgeFor = (cos: FakeCoS, extra: Partial<Parameters<typeof createCoSBridge>[0]> = {}) =>
  createCoSBridge({ directories: [cos.directory], pollMs: 10, streamMs: 2_000, ...extra });
const posts = (cos: FakeCoS) => cos.requests.filter(r => r.method === "POST" && r.path === "/v1/inputs").map(r => r.body!);
async function using<T>(work: (cos: FakeCoS) => Promise<T>, options?: Parameters<typeof fakeCoS>[0]) {
  const cos = await fakeCoS(options);
  try { return await work(cos); } finally { await cos.close(); }
}
const rejects = (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (error: unknown) => error instanceof ApiError && error.code === code);

test("finds Chat On Steroids' control-api folder on each platform, or the override", () => {
  assert.deepEqual(cosDirectories({}, "darwin", "/Users/a"), [
    "/Users/a/Library/Application Support/Chat On Steroids/control-api",
    "/Users/a/Library/Application Support/chat-on-steroids/control-api",
  ]);
  assert.equal(cosDirectories({ APPDATA: "C:\\Users\\a\\AppData\\Roaming" }, "win32", "C:\\Users\\a")[0],
    path.join("C:\\Users\\a\\AppData\\Roaming", "Chat On Steroids", "control-api"));
  assert.equal(cosDirectories({ XDG_CONFIG_HOME: "/x" }, "linux", "/home/a")[1], "/x/chat-on-steroids/control-api");
  assert.deepEqual(cosDirectories({ CANVAS_COS_DIR: "/tmp/cos" }, "linux", "/home/a"), ["/tmp/cos"]);
});

test("reads the endpoint and token, and refuses a missing, unknown or malformed one", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "canvas-cos-locate-"));
  try {
    assert.deepEqual(await locate([directory]), { missing: true });
    await writeFile(path.join(directory, "endpoint.json"), JSON.stringify({ protocol: 2, port: 4000 }));
    await writeFile(path.join(directory, "token"), "a".repeat(43));
    assert.deepEqual(await locate([directory]), { protocol: 2 });
    await writeFile(path.join(directory, "endpoint.json"), JSON.stringify({ protocol: 1, port: 4000 }));
    await writeFile(path.join(directory, "token"), "not a token\n");
    assert.deepEqual(await locate([directory]), { missing: true });
    await writeFile(path.join(directory, "token"), `${"b".repeat(43)}\n`);
    assert.deepEqual(await locate([path.join(directory, "absent"), directory]), { found: { port: 4000, token: "b".repeat(43), directory } });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a new chat gets the prompt as written or the folded branch, within CoS's message limit", () => {
  assert.equal(openingText([user("  Hello  ")]), "Hello");
  const folded = openingText([user("First"), assistant("Reply"), user("Second")]);
  assert.ok(folded.startsWith(OPENING_NOTE));
  assert.match(folded, /<turn role="user">\nFirst\n<\/turn>\n\n<turn role="assistant">\nReply\n<\/turn>\n\nMy last message:\n\nSecond$/);
  assert.equal(followUpText([user("a"), assistant("b"), user(" c ")]), "c");
  assert.throws(() => openingText([user("x"), assistant("y"), user("z".repeat(MAX_TEXT))]), (e: ApiError) => e.code === "cos_too_long" && /Summarize it/.test(e.message));
  assert.throws(() => followUpText([user("z".repeat(MAX_TEXT + 1))]), (e: ApiError) => e.code === "cos_too_long");
  assert.notEqual(digest([user("a"), assistant("b")]), digest([user("b"), assistant("a")]));
});

test("a text-only path keeps the digest earlier answers saved, and images change it", () => {
  const before = (messages: ChatMessage[]) => createHash("sha256").update(JSON.stringify(messages.map(m => [m.role, m.content]))).digest("hex");
  const path = [user("a"), assistant("b")];
  assert.equal(digest(path), before(path));
  assert.equal(digest([{ ...user("a"), images: [] }, assistant("b")]), before(path));
  assert.notEqual(digest([seeing("a", PNG), assistant("b")]), digest(path));
  assert.notEqual(digest([seeing("a", PNG), assistant("b")]), digest([seeing("a", JPEG), assistant("b")]));
});

test("images go as numbered uploads, named in a folded branch so each belongs to its turn", () => {
  assert.deepEqual(openingMessage([seeing("What is this?", PNG)]), {
    text: "What is this?", images: [{ name: "image-1.png", data: "iVBORw0KGgo=" }],
  });
  // CoS refuses empty text, so a prompt that is only images names them.
  assert.equal(openingText([seeing("", PNG, JPEG)]), "[Attached: image-1.png, image-2.jpg]");
  const folded = openingMessage([seeing("Compare", PNG), assistant("Done"), user("And this one?"), assistant("Which?"), seeing("This", JPEG)]);
  assert.deepEqual(folded.images.map(image => image.name), ["image-1.png", "image-2.jpg"]);
  assert.ok(folded.text.includes(`<turn role="user">\nCompare\n\n[Attached: image-1.png]\n</turn>`));
  assert.ok(folded.text.includes(`<turn role="user">\nAnd this one?\n</turn>`));
  assert.ok(folded.text.endsWith(`My last message:\n\nThis\n\n[Attached: image-2.jpg]`));
  // A follow-up carries only its own images; the chat holds the others.
  assert.deepEqual(followUpMessage([seeing("Compare", PNG), assistant("Done"), seeing("", JPEG)]), {
    text: "[Attached: image-1.jpg]", images: [{ name: "image-1.jpg", data: "/9j/4AAQ" }],
  });
  const many = Array.from({ length: 11 }, () => PNG);
  assert.equal(followUpMessage([seeing("a", ...many), assistant("b"), seeing("c", ...many)]).images.length, 11);
  assert.throws(() => openingMessage([seeing("a", ...many), assistant("b"), seeing("c", ...many)]),
    (e: ApiError) => e.code === "cos_too_many_images" && e.status === 413 && /Summarize it/.test(e.message));
  assert.throws(() => openingMessage([seeing("a", ...many, ...many)]), (e: ApiError) => e.code === "cos_too_many_images" && /fewer/.test(e.message));
  const large = `data:image/png;base64,${Buffer.alloc(12 * 1024 * 1024 + 1).toString("base64")}`;
  assert.throws(() => followUpMessage([seeing("big", large)]), (e: ApiError) => e.code === "attachment_limit");
});

test("connecting reports why Chat On Steroids can't be used yet", async () => {
  const empty = await mkdtemp(path.join(tmpdir(), "canvas-cos-empty-"));
  try {
    const bridge = createCoSBridge({ directories: [empty] });
    assert.deepEqual(bridge.state(), { enabled: false, status: "off" });
    await rejects(bridge.connect(), "cos_unavailable");
    assert.equal(bridge.state().status, "not_found");
    assert.match(bridge.state().issue!.message, /Local control API/);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    assert.equal(bridge.state().status, "actions_off");
    assert.match(bridge.state().issue!.message, /Allow actions/);
  }, { actions: false });
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    assert.deepEqual(bridge.state(), { enabled: true, status: "connected", fullText: true, images: true });
    // Canvas never sends an Origin, always the listener's own Host and the token.
    const [health] = cos.requests;
    assert.equal(health.path, "/v1/health");
    assert.equal(health.headers.origin, undefined);
    assert.equal(health.headers.authorization, `Bearer ${cos.token}`);
    await rejects(bridge.models(), "cos_models_unknown");
    bridge.disconnect();
    assert.deepEqual(bridge.state(), { enabled: false, status: "off" });
  }, { modelsReady: false });
});

test("lists the account's models with the thinking levels Canvas can choose", async () => {
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    const models = await bridge.models();
    assert.deepEqual(models.map(m => [m.id, m.label, m.efforts, m.defaultEffort, m.vision]), [
      ["gpt-6", "GPT-6", ["low", "medium", "high"], "medium", true],
      ["gpt-6-mini", "GPT-6 Mini", ["none", "low"], "none", true],
    ]);
    assert.ok(models.every(m => m.provider === "cos" && m.providerName === "Chat On Steroids"));
  });
  // A build without the staging route sends text only.
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    assert.equal(bridge.state().images, undefined);
    assert.ok((await bridge.models()).every(m => !m.vision && /text only/.test(m.description!)));
  }, { attachments: false });
});

test("a new chat uploads every image in its branch, and a follow-up only its own", async () => {
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    const signal = AbortSignal.timeout(10_000);
    const first = await bridge.generate({ model: "gpt-6", messages: [seeing("What is this?", PNG)], inputId: uuid(), signal });
    assert.deepEqual(staging(cos), [{ name: "image-1.png", data: "iVBORw0KGgo=" }]);
    const [id] = posts(cos)[0].attachmentIds as string[];
    assert.deepEqual(cos.staged.get(id), { name: "image-1.png", bytes: Buffer.from("iVBORw0KGgo=", "base64") });
    assert.equal(posts(cos)[0].text, "What is this?");

    // The images are part of what the chat has seen, so the next prompt continues it.
    const path1 = [seeing("What is this?", PNG), assistant(first.content), seeing("And this?", JPEG)];
    const second = await bridge.generate({ model: "gpt-6", messages: path1, parent: first.cos, inputId: uuid(), signal });
    assert.equal(second.cos.sessionId, first.cos.sessionId);
    assert.equal(staging(cos).length, 2);
    assert.equal(staging(cos)[1].name, "image-1.jpg");
    assert.equal((posts(cos)[1].attachmentIds as string[]).length, 1);
    const third = await bridge.generate({ model: "gpt-6", messages: [...path1, assistant(second.content), user("Thanks")], parent: second.cos, inputId: uuid(), signal });
    assert.equal(third.cos.sessionId, first.cos.sessionId);
    assert.equal(posts(cos)[2].attachmentIds, undefined);
    assert.equal(staging(cos).length, 2);

    // The same words with another image are another path: a new chat gets both images.
    const other = await bridge.generate({ model: "gpt-6", messages: [seeing("What is this?", JPEG), assistant(first.content), seeing("And this?", JPEG)], parent: first.cos, inputId: uuid(), signal });
    assert.notEqual(other.cos.sessionId, first.cos.sessionId);
    assert.deepEqual(staging(cos).slice(2).map(body => body.name), ["image-1.jpg", "image-2.jpg"]);
    assert.equal((posts(cos)[3].attachmentIds as string[]).length, 2);
  });
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    await rejects(bridge.generate({ model: "gpt-6", messages: [seeing("Look", PNG)], inputId: uuid(), signal: AbortSignal.timeout(5_000) }), "image_unsupported");
    assert.equal(posts(cos).length, 0);
    // Text still goes, and CoS never sees a field it doesn't know.
    assert.equal((await bridge.generate({ model: "gpt-6", messages: [user("Hi")], inputId: uuid(), signal: AbortSignal.timeout(10_000) })).content, "Answer to: Hi");
  }, { attachments: false });
});

test("a follow-up continues the same chat, while a side branch or changed context opens a new one", async () => {
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    const signal = AbortSignal.timeout(10_000);
    const first = await bridge.generate({ model: "gpt-6", messages: [user("Hello")], inputId: uuid(), signal });
    assert.equal(first.content, "Answer to: Hello");
    assert.equal(first.finishReason, "stop");
    assert.equal(first.cos.sessionId, posts(cos)[0].id);
    assert.deepEqual(posts(cos)[0], { id: first.cos.sessionId, text: "Hello", model: "gpt-6", reasoningEffort: "medium" });

    const path1 = [user("Hello"), assistant(first.content), user("More")];
    const second = await bridge.generate({ model: "gpt-6", reasoning: "high", messages: path1, parent: first.cos, inputId: uuid(), signal });
    assert.equal(second.cos.sessionId, first.cos.sessionId);
    assert.deepEqual(posts(cos)[1], { id: posts(cos)[1].id, sessionId: first.cos.sessionId, text: "More", model: "gpt-6", reasoningEffort: "high" });

    // A sibling of "More": the chat has moved on, so this branch gets its own chat.
    const sibling = await bridge.generate({ model: "gpt-6", messages: [user("Hello"), assistant(first.content), user("Instead")], parent: first.cos, inputId: uuid(), signal });
    assert.notEqual(sibling.cos.sessionId, first.cos.sessionId);
    assert.equal(posts(cos)[2].sessionId, undefined);
    assert.match(posts(cos)[2].text as string, /^This conversation continues from Canvas[\s\S]*My last message:\n\nInstead$/);

    // The same parent with different earlier context, as after an edit or a cut.
    const third = await bridge.generate({ model: "gpt-6", messages: [user("Hi"), assistant(second.content), user("Next")], parent: second.cos, inputId: uuid(), signal });
    assert.notEqual(third.cos.sessionId, second.cos.sessionId);
    assert.equal(cos.sessions.size, 3);
    assert.ok(cos.requests.some(r => r.path.includes("/events/stream?")));
  });
});

test("answers still arrive by polling when CoS has no event stream to spare", async () => {
  await using(async cos => {
    cos.behavior.delayMs = 60;
    const bridge = bridgeFor(cos);
    await bridge.connect();
    const result = await bridge.generate({ model: "gpt-6", messages: [user("Busy")], inputId: uuid(), signal: AbortSignal.timeout(10_000) });
    assert.equal(result.content, "Answer to: Busy");
    assert.ok(cos.requests.some(r => r.path.includes("/events/stream?")));
  }, { streamsBusy: true });
});

test("long answers are read whole when CoS offers it, and marked cut when it doesn't", async () => {
  for (const fullText of [true, false]) {
    await using(async cos => {
      cos.behavior.reply = () => "x".repeat(5_000);
      const bridge = bridgeFor(cos);
      await bridge.connect();
      const result = await bridge.generate({ model: "gpt-6", messages: [user("Long")], inputId: uuid(), signal: AbortSignal.timeout(10_000) });
      if (fullText) {
        assert.equal(result.content, "x".repeat(5_000));
        assert.equal(result.finishReason, "stop");
      } else {
        assert.equal(result.content, `${"x".repeat(4_000)}\n\n${TRUNCATED_NOTE}`);
        assert.equal(result.finishReason, "length");
      }
      assert.equal(result.cos.digest, digest([user("Long"), assistant(result.content)]));
    }, { fullText });
  }
});

test("a retry with the same attempt waits for its answer instead of sending again", async () => {
  await using(async cos => {
    cos.behavior.reply = () => null;
    const bridge = bridgeFor(cos);
    await bridge.connect();
    const inputId = uuid();
    const controller = new AbortController();
    const waiting = bridge.generate({ model: "gpt-6", messages: [user("Held")], inputId, signal: controller.signal });
    while (!cos.inputs.some(row => row.delivery === "sent")) await new Promise(r => setTimeout(r, 10));
    controller.abort();
    await assert.rejects(waiting);
    const retry = bridge.generate({ model: "gpt-6", messages: [user("Held")], inputId, signal: AbortSignal.timeout(10_000) });
    setTimeout(() => cos.release(inputId), 100);
    assert.equal((await retry).content, "Held answer to: Held");
    assert.equal(posts(cos).length, 1);
  });
});

test("CoS failures become retryable errors on the answer", async () => {
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    const ask = () => bridge.generate({ model: "gpt-6", messages: [user("Hi")], inputId: uuid(), signal: AbortSignal.timeout(10_000) });
    cos.behavior.deliver = "not_sent";
    await rejects(ask(), "cos_not_sent");
    cos.behavior.deliver = "sent";
    cos.behavior.outcome = "stopped";
    await rejects(ask(), "cos_turn_failed");
    cos.behavior.outcome = "completed";
    cos.behavior.chatError = true;
    await assert.rejects(ask(), (error: ApiError) => error.code === "cos_chat_error" && /usage limit/.test(error.message));
    cos.behavior.chatError = false;
    await rejects(bridge.generate({ model: "gpt-7", messages: [user("Hi")], inputId: uuid(), signal: AbortSignal.timeout(5_000) }), "model_unavailable");
    await rejects(bridge.generate({ model: "gpt-6", messages: [user("x".repeat(MAX_TEXT + 1))], inputId: uuid(), signal: AbortSignal.timeout(5_000) }), "cos_too_long");
    cos.settings.actions = false;
    await rejects(ask(), "cos_actions_off");
    // Switched back on in CoS: the next send works without reconnecting.
    cos.settings.actions = true;
    assert.equal((await ask()).content, "Answer to: Hi");
  });
});

test("a new CoS launch with a new token is picked up without reconnecting", async () => {
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    await bridge.models();
    await cos.restart();
    const result = await bridge.generate({ model: "gpt-6", messages: [user("After restart")], inputId: uuid(), signal: AbortSignal.timeout(10_000) });
    assert.equal(result.content, "Answer to: After restart");
  });
});

// The Canvas API, with Chat On Steroids connected through the provider dialog.
async function start(cos: FakeCoS, dataDir: string) {
  const server: Server = createServer(createApp({ dataDir, cos: bridgeFor(cos) }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (route: string, method = "GET", body?: unknown) => fetch(origin + route, {
    method, headers: { Origin: origin, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const close = () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  return { request, close };
}

test("the API connects Chat On Steroids, lists its models, answers through it and remembers the choice", async () => {
  await using(async cos => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "canvas-cos-api-"));
    try {
      let app = await start(cos, dataDir);
      let state = await (await app.request("/api/providers")).json() as ProvidersState;
      assert.deepEqual(state.cos, { enabled: false, status: "off" });
      state = await (await app.request("/api/providers/cos", "POST", {})).json() as ProvidersState;
      assert.equal(state.cos?.status, "connected");
      assert.deepEqual(state.connected.map(c => `${c.id}:${c.source}`), ["cos:cos"]);
      assert.doesNotMatch(JSON.stringify(state), new RegExp(cos.token));
      const { models } = await (await app.request("/api/models")).json() as { models: Array<{ provider: string; id: string }> };
      assert.deepEqual(models.map(m => `${m.provider}/${m.id}`), ["cos/gpt-6", "cos/gpt-6-mini"]);

      const chat = (extra: Record<string, unknown>) => app.request("/api/chat", "POST", {
        canvasId: "canvas-1", requestId: "answer-1", provider: "cos", model: "gpt-6", messages: [user("Hello")], ...extra,
      });
      assert.equal((await chat({})).status, 400);
      assert.equal((await chat({ inputId: "NOT-A-UUID" })).status, 400);
      // A link that doesn't look right is ignored, and the prompt opens a new chat.
      const odd = await chat({ inputId: uuid(), cos: { sessionId: "../x", digest: "nope" } });
      assert.equal((await odd.json()).content, "Answer to: Hello");
      assert.ok(cos.requests.every(r => !r.path.includes("..")));
      const image = await chat({ inputId: uuid(), messages: [seeing("Look", PNG)] });
      assert.equal((await image.json()).content, "Answer to: Look");
      assert.equal(cos.staged.size, 1);
      const answered = await chat({ inputId: uuid() });
      assert.equal(answered.status, 200);
      const completion = await answered.json();
      assert.equal(completion.content, "Answer to: Hello");
      assert.match(completion.cos.digest, /^[0-9a-f]{64}$/);
      await app.close();

      // Reconnects at startup, and Disconnect forgets it.
      app = await start(cos, dataDir);
      state = await (await app.request("/api/providers")).json() as ProvidersState;
      assert.equal(state.cos?.status, "connected");
      state = await (await app.request("/api/providers/cos", "DELETE")).json() as ProvidersState;
      assert.deepEqual(state.cos, { enabled: false, status: "off" });
      assert.equal((await (await chat({ inputId: uuid() })).json()).error.code, "not_connected");
      await app.close();
      app = await start(cos, dataDir);
      state = await (await app.request("/api/providers")).json() as ProvidersState;
      assert.equal(state.cos?.enabled, false);
      await app.close();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

test("the API refuses images for a Chat On Steroids build that sends text only", async () => {
  await using(async cos => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "canvas-cos-text-"));
    const app = await start(cos, dataDir);
    try {
      await app.request("/api/providers/cos", "POST", {});
      const response = await app.request("/api/chat", "POST", {
        canvasId: "canvas-1", requestId: "answer-1", provider: "cos", model: "gpt-6", messages: [seeing("Look", PNG)], inputId: uuid(),
      });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, "image_unsupported");
      assert.equal(posts(cos).length, 0);
    } finally {
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, { attachments: false });
});

test("disconnecting stops an answer Chat On Steroids is still writing", async () => {
  await using(async cos => {
    cos.behavior.reply = () => null;
    const dataDir = await mkdtemp(path.join(tmpdir(), "canvas-cos-stop-"));
    const app = await start(cos, dataDir);
    try {
      await app.request("/api/providers/cos", "POST", {});
      const pending = app.request("/api/chat", "POST", {
        canvasId: "canvas-1", requestId: "answer-1", provider: "cos", model: "gpt-6", messages: [user("Hold")], inputId: uuid(),
      });
      while (!cos.inputs.some(row => row.delivery === "sent")) await new Promise(r => setTimeout(r, 10));
      await app.request("/api/providers/cos", "DELETE");
      const response = await pending;
      assert.equal((await response.json()).error.code, "cos_disconnected");
      assert.ok(cos.requests.some(r => r.method === "POST" && /\/v1\/sessions\/[^/]+\/stop$/.test(r.path)));
    } finally {
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
