import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../server/app";
import { createCoSBridge, fallbackId } from "../server/cos";
import { cosDirectories, locate } from "../server/cos/locate";
import { createHash } from "node:crypto";
import { digest, followUpMessage, openingMessage, OPENING_NOTE, SUMMARY_OPENING_NOTE } from "../server/cos/transcript";
import { ApiError } from "../server/provider";
import { newCanvas, SUMMARY_PROMPT } from "../shared/graph";
import { withGeneratedNote } from "../shared/generated";
import type { ChatMessage, Completion, ProvidersState } from "../shared/types";
import { BRANCH_UNAVAILABLE, fakeCoS, type FakeCoS } from "./cos-fixture";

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
  createCoSBridge({ directories: [cos.directory], pollMs: 10, streamMs: 2_000, errorMs: 200, imageMs: 300, settleMs: 20, ...extra });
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

test("a new chat gets the prompt as written, or starts from the message it follows, with no length limit", () => {
  assert.equal(openingText([user("  Hello  ")]), "Hello");
  // Only the message the prompt follows goes with it, never the whole branch.
  const folded = openingText([user("First"), assistant("Reply"), user("Second")]);
  assert.equal(folded, `${OPENING_NOTE}\n\n<turn role="assistant">\nReply\n</turn>\n\nMy last message:\n\nSecond`);
  assert.doesNotMatch(folded, /First/);
  // A summary request sees everything it summarizes.
  const summary = openingText([user("First"), assistant("Reply"), user(SUMMARY_PROMPT)]);
  assert.equal(summary, `${SUMMARY_OPENING_NOTE}\n\n<turn role="user">\nFirst\n</turn>\n\n<turn role="assistant">\nReply\n</turn>\n\nMy last message:\n\n${SUMMARY_PROMPT}`);
  assert.equal(followUpText([user("a"), assistant("b"), user(" c ")]), "c");
  const long = "z".repeat(200_000);
  assert.equal(followUpText([user(long)]), long);
  assert.ok(openingText([user("x"), assistant("y"), user(long)]).endsWith(`My last message:\n\n${long}`));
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

test("images go as numbered uploads, named in a folded message so each belongs to its turn", () => {
  assert.deepEqual(openingMessage([seeing("What is this?", PNG)]), {
    text: "What is this?", images: [{ name: "image-1.png", data: "iVBORw0KGgo=" }],
  });
  // CoS refuses empty text, so a prompt that is only images names them.
  assert.equal(openingText([seeing("", PNG, JPEG)]), "[Attached: image-1.png, image-2.jpg]");
  // A new chat gets the images of what it is sent: the prompt's, not the earlier branch's.
  const started = openingMessage([seeing("Compare", PNG), assistant("Done"), seeing("This", JPEG)]);
  assert.deepEqual(started.images.map(image => image.name), ["image-1.jpg"]);
  assert.ok(started.text.endsWith(`<turn role="assistant">\nDone\n</turn>\n\nMy last message:\n\nThis\n\n[Attached: image-1.jpg]`));
  const folded = openingMessage([seeing("Compare", PNG), assistant("Done"), user("And this one?"), assistant("Which?"), seeing("This", JPEG), assistant("A boat"), user(SUMMARY_PROMPT)]);
  assert.deepEqual(folded.images.map(image => image.name), ["image-1.png", "image-2.jpg"]);
  assert.ok(folded.text.includes(`<turn role="user">\nCompare\n\n[Attached: image-1.png]\n</turn>`));
  assert.ok(folded.text.includes(`<turn role="user">\nAnd this one?\n</turn>`));
  assert.ok(folded.text.includes(`<turn role="user">\nThis\n\n[Attached: image-2.jpg]\n</turn>`));
  // A follow-up carries only its own images; the chat holds the others.
  assert.deepEqual(followUpMessage([seeing("Compare", PNG), assistant("Done"), seeing("", JPEG)]), {
    text: "[Attached: image-1.jpg]", images: [{ name: "image-1.jpg", data: "/9j/4AAQ" }],
  });
  const many = Array.from({ length: 11 }, () => PNG);
  assert.equal(followUpMessage([seeing("a", ...many), assistant("b"), seeing("c", ...many)]).images.length, 11);
  assert.equal(openingMessage([seeing("a", ...many), assistant("b"), seeing("c", ...many)]).images.length, 11);
  assert.throws(() => openingMessage([seeing("a", ...many), assistant("b"), seeing("c", ...many), assistant("d"), user(SUMMARY_PROMPT)]),
    (e: ApiError) => e.code === "cos_too_many_images" && e.status === 413);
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
    assert.deepEqual(bridge.state(), { enabled: true, status: "connected", images: true });
    // Canvas never sends an Origin, always the listener's own Host and the token.
    const [health] = cos.requests;
    assert.equal(health.path, "/v1/health");
    assert.equal(health.headers.origin, undefined);
    assert.equal(health.headers.authorization, `Bearer ${cos.token}`);
    await rejects(bridge.models(), "cos_models_unknown");
    bridge.disconnect();
    assert.deepEqual(bridge.state(), { enabled: false, status: "off" });
  }, { modelsReady: false });
  // A build that adds its own instructions and cuts answers is never sent to.
  for (const options of [{ stock: true }, { fullText: false }]) await using(async cos => {
    const bridge = bridgeFor(cos);
    await rejects(bridge.connect(), "cos_outdated");
    assert.equal(bridge.state().status, "outdated");
    assert.match(bridge.state().issue!.message, /Canvas build/);
    await rejects(bridge.generate({ model: "gpt-6", messages: [user("Hi")], inputId: uuid(), signal: AbortSignal.timeout(5_000) }), "cos_outdated");
    assert.equal(posts(cos).length, 0);
  }, options);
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

test("a new chat uploads the images of what it is sent, and a follow-up only its own", async () => {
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

    // The same words with another image are another path: a new chat, with the prompt's image only.
    const other = await bridge.generate({ model: "gpt-6", messages: [seeing("What is this?", JPEG), assistant(first.content), seeing("And this?", JPEG)], parent: first.cos, inputId: uuid(), signal });
    assert.notEqual(other.cos.sessionId, first.cos.sessionId);
    assert.equal(posts(cos)[3].branch, undefined);
    assert.deepEqual(staging(cos).slice(2).map(body => body.name), ["image-1.jpg"]);
    assert.equal((posts(cos)[3].attachmentIds as string[]).length, 1);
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
    // Every message goes plain: CoS adds nothing to what Canvas sends.
    assert.deepEqual(posts(cos)[0], { id: first.cos.sessionId, plain: true, text: "Hello", model: "gpt-6", reasoningEffort: "medium" });

    const path1 = [user("Hello"), assistant(first.content), user("More")];
    const second = await bridge.generate({ model: "gpt-6", reasoning: "high", messages: path1, parent: first.cos, inputId: uuid(), signal });
    assert.equal(second.cos.sessionId, first.cos.sessionId);
    assert.deepEqual(posts(cos)[1], { id: posts(cos)[1].id, sessionId: first.cos.sessionId, plain: true, text: "More", model: "gpt-6", reasoningEffort: "high" });

    // A sibling of "More": the chat has moved on, so this prompt starts ChatGPT's own branch at
    // "Hello"'s answer, which holds the chat's history up to there. Only the prompt goes.
    const source = cos.sessions.get(first.cos.sessionId!)!;
    const sibling = await bridge.generate({ model: "gpt-6", messages: [user("Hello"), assistant(first.content), user("Instead")], parent: first.cos, inputId: uuid(), signal });
    assert.notEqual(sibling.cos.sessionId, first.cos.sessionId);
    assert.deepEqual(posts(cos)[2], {
      id: sibling.cos.sessionId, plain: true, text: "Instead", model: "gpt-6", reasoningEffort: "medium",
      branch: { sessionId: first.cos.sessionId, conversationId: source.conversationId, messageId: first.cos.messageId },
    });
    assert.equal(sibling.content, "Answer to: Instead");
    // The branch continues like any chat.
    const deeper = await bridge.generate({ model: "gpt-6", messages: [user("Hello"), assistant(first.content), user("Instead"), assistant(sibling.content), user("Go on")], parent: sibling.cos, inputId: uuid(), signal });
    assert.equal(deeper.cos.sessionId, sibling.cos.sessionId);
    assert.equal(posts(cos)[3].text, "Go on");

    // The same parent with different earlier context, as after a cut: no branch inherits hidden
    // history, so a new chat starts from the message the prompt follows.
    const third = await bridge.generate({ model: "gpt-6", messages: [user("Hi"), assistant(second.content), user("Next")], parent: second.cos, inputId: uuid(), signal });
    assert.notEqual(third.cos.sessionId, second.cos.sessionId);
    assert.equal(posts(cos)[4].branch, undefined);
    assert.equal(posts(cos)[4].text, `${OPENING_NOTE}\n\n<turn role="assistant">\n${second.content}\n</turn>\n\nMy last message:\n\nNext`);
    assert.equal(cos.sessions.size, 3);
    assert.ok(cos.requests.some(r => r.path.includes("/events/stream?")));
  });
});

test("a branch ChatGPT can't make goes on as a new chat, once, even across a retry", async () => {
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    const signal = AbortSignal.timeout(10_000);
    const first = await bridge.generate({ model: "gpt-6", messages: [user("Hello")], inputId: uuid(), signal });
    await bridge.generate({ model: "gpt-6", messages: [user("Hello"), assistant(first.content), user("More")], parent: first.cos, inputId: uuid(), signal });
    const path1 = [user("Hello"), assistant(first.content), user("Instead")];

    // The page reports it couldn't branch: nothing was sent, so a new chat starts at once.
    cos.behavior.branchFails = true;
    const inputId = uuid();
    const result = await bridge.generate({ model: "gpt-6", messages: path1, parent: first.cos, inputId, signal });
    assert.equal(result.content, "Answer to: Instead");
    assert.equal(result.cos.sessionId, fallbackId(inputId));
    const [branchPost, freshPost] = posts(cos).slice(2);
    assert.equal(branchPost.id, inputId);
    assert.ok(branchPost.branch);
    assert.deepEqual(freshPost, { id: fallbackId(inputId), plain: true, text: `${OPENING_NOTE}\n\n<turn role="assistant">\n${first.content}\n</turn>\n\nMy last message:\n\nInstead`, model: "gpt-6", reasoningEffort: "medium" });
    assert.equal(cos.inputs.find(row => row.id === inputId)?.error, BRANCH_UNAVAILABLE);
    // A retry of the same attempt, as after a reload, waits for that new chat and sends nothing.
    const again = await bridge.generate({ model: "gpt-6", messages: path1, parent: first.cos, inputId, signal });
    assert.equal(again.cos.sessionId, fallbackId(inputId));
    assert.equal(posts(cos).length, 4);

    // CoS refuses the branch outright: the same fallback, without an error.
    cos.behavior.branchFails = false;
    cos.behavior.refuseBranch = true;
    const refused = uuid();
    assert.equal((await bridge.generate({ model: "gpt-6", messages: path1, parent: first.cos, inputId: refused, signal })).cos.sessionId, fallbackId(refused));
    assert.equal(posts(cos).at(-1)!.id, fallbackId(refused));
    cos.behavior.refuseBranch = false;

    // A source still writing isn't waited for.
    const source = cos.sessions.get(first.cos.sessionId!)!;
    source.activeTurnId = "turn-busy";
    const busy = await bridge.generate({ model: "gpt-6", messages: path1, parent: first.cos, inputId: uuid(), signal });
    assert.equal(posts(cos).at(-1)!.branch, undefined);
    assert.equal(busy.cos.sessionId, posts(cos).at(-1)!.id);
    source.activeTurnId = null;

    // An answer from another provider has no chat to branch: a new chat with that answer.
    await bridge.generate({ model: "gpt-6", messages: [user("Hi"), assistant("From elsewhere"), user("Next")], inputId: uuid(), signal });
    assert.match(posts(cos).at(-1)!.text as string, /<turn role="assistant">\nFrom elsewhere\n<\/turn>\n\nMy last message:\n\nNext$/);
  });
  // A build without branches starts a new chat the same way.
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    const signal = AbortSignal.timeout(10_000);
    const first = await bridge.generate({ model: "gpt-6", messages: [user("Hello")], inputId: uuid(), signal });
    await bridge.generate({ model: "gpt-6", messages: [user("Hello"), assistant(first.content), user("More")], parent: first.cos, inputId: uuid(), signal });
    await bridge.generate({ model: "gpt-6", messages: [user("Hello"), assistant(first.content), user("Instead")], parent: first.cos, inputId: uuid(), signal });
    assert.ok(posts(cos).every(body => body.branch === undefined));
    assert.match(posts(cos)[2].text as string, /^This conversation continues from Canvas/);
  }, { branching: false });
});

test("a summary opens a new chat with the whole branch, never a continued or branched one", async () => {
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    const signal = AbortSignal.timeout(10_000);
    const first = await bridge.generate({ model: "gpt-6", messages: [user("Hello")], inputId: uuid(), signal });
    const summary = await bridge.generate({ model: "gpt-6", messages: [user("Hello"), assistant(first.content), user(SUMMARY_PROMPT)], parent: first.cos, inputId: uuid(), signal });
    assert.notEqual(summary.cos.sessionId, first.cos.sessionId);
    const sent = posts(cos)[1];
    assert.equal(sent.sessionId, undefined);
    assert.equal(sent.branch, undefined);
    assert.equal(sent.text, `${SUMMARY_OPENING_NOTE}\n\n<turn role="user">\nHello\n</turn>\n\n<turn role="assistant">\n${first.content}\n</turn>\n\nMy last message:\n\n${SUMMARY_PROMPT}`);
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

test("long answers are read whole, and a busy read is tried again, never saved cut", async () => {
  await using(async cos => {
    cos.behavior.reply = () => "x".repeat(50_000);
    const bridge = bridgeFor(cos);
    await bridge.connect();
    const signal = AbortSignal.timeout(10_000);
    cos.behavior.textBusy = 2;
    const result = await bridge.generate({ model: "gpt-6", messages: [user("Long")], inputId: uuid(), signal });
    assert.equal(result.content, "x".repeat(50_000));
    assert.equal(result.finishReason, "stop");
    assert.equal(result.cos.digest, digest([user("Long"), assistant(result.content)]));

    // Still busy after several tries: an error to retry, and the retry reads without sending again.
    cos.behavior.textBusy = 100;
    const inputId = uuid();
    await rejects(bridge.generate({ model: "gpt-6", messages: [user("Again")], inputId, signal }), "cos_read_failed");
    cos.behavior.textBusy = 0;
    assert.equal((await bridge.generate({ model: "gpt-6", messages: [user("Again")], inputId, signal })).content, "x".repeat(50_000));
    assert.equal(posts(cos).length, 2);
  });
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
    // No length limit of Canvas's own: a long prompt goes whole, and one CoS can't take is a warning to retry.
    const long = "y".repeat(300_000);
    assert.equal((await bridge.generate({ model: "gpt-6", messages: [user(long)], inputId: uuid(), signal: AbortSignal.timeout(10_000) })).content, `Answer to: ${long}`);
    assert.equal(posts(cos).at(-1)!.text, long);
    await assert.rejects(bridge.generate({ model: "gpt-6", messages: [user("z".repeat(17 * 1024 * 1024))], inputId: uuid(), signal: AbortSignal.timeout(10_000) }),
      (error: ApiError) => error.code === "cos_too_long" && error.status === 413 && /Summarize it/.test(error.message));
    // ChatGPT shows an error card instead of answering, as it does for a message that is too long.
    cos.behavior.card = "The message you submitted was too long, please reload the conversation and submit something shorter.";
    await assert.rejects(ask(), (error: ApiError) => error.code === "cos_chat_error" && /submitted was too long/.test(error.message) && /shorten it/.test(error.message));
    cos.behavior.cardHolds = true;
    await assert.rejects(ask(), (error: ApiError) => error.code === "cos_chat_error" && /submitted was too long/.test(error.message));
    cos.behavior.card = null;
    cos.behavior.cardHolds = false;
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

const imageReads = (cos: FakeCoS) => cos.requests.filter(r => r.method === "GET" && /\/images\/\d+$/.test(r.path));
const previewOf = (cos: FakeCoS, sessionId: string, position: number) => cos.previews.get(`${sessionId}/${position}`)!;
const imageRows = (cos: FakeCoS, sessionId: string) => cos.sessions.get(sessionId)!.events.filter(e => e.kind === "native_image");

test("an answer brings back the images ChatGPT generated, with or without text", async () => {
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    const signal = AbortSignal.timeout(10_000);
    // Text and two images, on ChatGPT's classic page.
    cos.behavior.image = { count: 2, text: true };
    const both = await bridge.generate({ model: "gpt-6", messages: [user("Draw two boats")], inputId: uuid(), signal });
    assert.equal(both.content, "Answer to: Draw two boats");
    const rows = imageRows(cos, both.cos.sessionId!);
    assert.deepEqual(both.generated?.map(image => Buffer.from(image.data)), [previewOf(cos, both.cos.sessionId!, rows[0].position), previewOf(cos, both.cos.sessionId!, rows[1].position)]);
    assert.deepEqual(both.generated?.map(({ mime, width, height }) => ({ mime, width, height })), [{ mime: "image/webp", width: 1, height: 1 }, { mime: "image/webp", width: 1, height: 1 }]);
    // The digest covers the answer as Canvas will send it again: its text and a note.
    assert.equal(both.cos.digest, digest([user("Draw two boats"), assistant(withGeneratedNote(both.content, 2))]));

    // Only an image, on the classic page: an empty final answer comes with it.
    cos.behavior.image = { count: 1 };
    const classic = await bridge.generate({ model: "gpt-6", messages: [user("Draw a boat")], inputId: uuid(), signal });
    assert.equal(classic.content, "");
    assert.equal(classic.generated?.length, 1);
    const final = cos.sessions.get(classic.cos.sessionId!)!.events.find(e => e.kind === "assistant_message")!;
    assert.equal(classic.cos.messageId, final.messageId);

    // Only an image, on ChatGPT's newer page: no answer text is recorded at all.
    cos.behavior.image = { shell: "new" };
    const prompt = [user("Draw a cat")];
    const only = await bridge.generate({ model: "gpt-6", messages: prompt, inputId: uuid(), signal });
    assert.equal(only.content, "");
    assert.equal(only.generated?.length, 1);
    assert.equal(only.cos.messageId, imageRows(cos, only.cos.sessionId!)[0].messageId);
    assert.equal(only.cos.digest, digest([...prompt, assistant(withGeneratedNote("", 1))]));

    // Below it, the chat continues with only the new prompt; a sibling branches at the image.
    cos.behavior.image = null;
    const context = [...prompt, assistant(withGeneratedNote("", 1))];
    const next = await bridge.generate({ model: "gpt-6", messages: [...context, user("Make it blue")], parent: only.cos, inputId: uuid(), signal });
    assert.equal(next.cos.sessionId, only.cos.sessionId);
    assert.deepEqual(posts(cos).at(-1), { id: posts(cos).at(-1)!.id, sessionId: only.cos.sessionId, plain: true, text: "Make it blue", model: "gpt-6", reasoningEffort: "medium" });
    assert.equal(next.generated, undefined);
    assert.equal(next.cos.digest, digest([...context, user("Make it blue"), assistant(next.content)]));
    const sibling = await bridge.generate({ model: "gpt-6", messages: [...context, user("Make it red")], parent: only.cos, inputId: uuid(), signal });
    assert.equal((posts(cos).at(-1)!.branch as { messageId?: string } | undefined)?.messageId, only.cos.messageId);
    assert.equal(sibling.content, "Answer to: Make it red");
  });
});

test("images CoS is still copying are waited for, and a retry reads them without sending again", async () => {
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    const signal = AbortSignal.timeout(10_000);
    // Kept a little after the turn ends: still part of the answer.
    cos.behavior.image = { shell: "new", lagMs: 100 };
    const late = await bridge.generate({ model: "gpt-6", messages: [user("Draw")], inputId: uuid(), signal });
    assert.equal(late.generated?.length, 1);

    // Kept after the wait: a retry with the same attempt reads it, and nothing is sent twice.
    cos.behavior.image = { shell: "new", lagMs: 600 };
    const inputId = uuid();
    await rejects(bridge.generate({ model: "gpt-6", messages: [user("Draw slowly")], inputId, signal }), "cos_images_pending");
    const sent = posts(cos).length;
    await new Promise(resolve => setTimeout(resolve, 400));
    const retried = await bridge.generate({ model: "gpt-6", messages: [user("Draw slowly")], inputId, signal });
    assert.equal(retried.generated?.length, 1);
    assert.equal(posts(cos).length, sent);

    // A busy image read is tried again.
    cos.behavior.image = { count: 1, text: true };
    cos.behavior.imageBusy = 2;
    const busy = await bridge.generate({ model: "gpt-6", messages: [user("Draw again")], inputId: uuid(), signal });
    assert.equal(busy.generated?.length, 1);
    assert.equal(cos.behavior.imageBusy, 0);
  });
});

test("an image CoS couldn't keep is left out, and an answer with nothing left asks ChatGPT again", async () => {
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    const signal = AbortSignal.timeout(10_000);
    // Storage full: the text is saved alone, with the digest of a text answer.
    cos.behavior.image = { count: 1, text: true, preview: "quota" };
    const text = await bridge.generate({ model: "gpt-6", messages: [user("Draw")], inputId: uuid(), signal });
    assert.equal(text.content, "Answer to: Draw");
    assert.equal(text.generated, undefined);
    assert.equal(text.cos.digest, digest([user("Draw"), assistant(text.content)]));
    assert.equal(imageReads(cos).length, 0);
    // Nothing left at all.
    cos.behavior.image = { shell: "new", preview: "quota" };
    await rejects(bridge.generate({ model: "gpt-6", messages: [user("Draw")], inputId: uuid(), signal }), "cos_images_unavailable");
    // An image the page hasn't drawn yet may still be kept: it is waited for, not left out.
    cos.behavior.image = { shell: "new", preview: "not_loaded" };
    await rejects(bridge.generate({ model: "gpt-6", messages: [user("Draw")], inputId: uuid(), signal }), "cos_images_pending");
  });
});

test("a Chat On Steroids build without generated images is followed as before", async () => {
  await using(async cos => {
    const bridge = bridgeFor(cos);
    await bridge.connect();
    const signal = AbortSignal.timeout(10_000);
    cos.behavior.image = { count: 1, text: true };
    const answer = await bridge.generate({ model: "gpt-6", messages: [user("Draw")], inputId: uuid(), signal });
    assert.equal(answer.content, "Answer to: Draw");
    assert.equal(answer.generated, undefined);
    cos.behavior.image = { shell: "new" };
    await rejects(bridge.generate({ model: "gpt-6", messages: [user("Draw")], inputId: uuid(), signal }), "cos_turn_failed");
    assert.ok(cos.requests.every(r => !r.path.includes("native_image") && !/\/images\//.test(r.path)));
  }, { images: false });
});

test("the API stores an answer's generated images before returning it, so its canvas saves", async () => {
  await using(async cos => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "canvas-cos-images-"));
    try {
      const app = await start(cos, dataDir);
      await app.request("/api/providers/cos", "POST", {});
      cos.behavior.image = { count: 2, text: true };
      const response = await app.request("/api/chat", "POST", {
        canvasId: "canvas-1", requestId: "answer-1", provider: "cos", model: "gpt-6", messages: [user("Draw")], inputId: uuid(),
      });
      assert.equal(response.status, 200);
      const completion = await response.json() as Completion & { generated?: unknown };
      assert.equal(completion.generated, undefined);
      assert.equal(completion.images?.length, 2);
      const session = completion.cos!.sessionId!;
      const rows = imageRows(cos, session);
      for (const [index, image] of completion.images!.entries()) {
        const bytes = previewOf(cos, session, rows[index].position);
        assert.match(image.id, /^generated-[0-9a-f]{48}$/);
        assert.deepEqual({ ...image, id: undefined }, { id: undefined, mime: "image/webp", bytes: bytes.length, width: 1, height: 1 });
        const stored = await app.request(`/api/workspace/attachments/${image.id}`);
        assert.equal(stored.headers.get("content-type"), "image/webp");
        assert.ok(Buffer.from(await stored.arrayBuffer()).equals(bytes));
      }
      // The answer saves with its images, as the client saves it.
      const canvas = newCanvas();
      canvas.messages = [
        { id: "prompt-1", role: "user", content: "Draw", parentId: null, position: { x: 0, y: 0 }, createdAt: 1, status: "complete" },
        { id: "answer-1", role: "assistant", content: completion.content, parentId: "prompt-1", position: { x: 0, y: 300 }, createdAt: 2, status: "complete", images: completion.images },
      ];
      assert.equal((await app.request(`/api/workspace/canvases/${canvas.id}`, "PUT", canvas)).status, 200);
      await app.close();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
